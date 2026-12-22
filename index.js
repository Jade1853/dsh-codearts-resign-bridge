/**
 * dsh-codearts-resign-bridge — Host half.
 *
 * 码道（CodeArts）插件的账号令牌每两小时刷新一次，刷新时 accessKeyId /
 * secretAccessKey / securityToken 会一起轮换（keeper 进程回写到
 * ~/.dsh/.codearts-accounts.json）。本地代理 billion-context 给码道的签名请求
 * 做重签时，要一个跟得上轮换的凭据，所以本插件做两件事：
 *
 *   1. 把账号文件里最新的 AK / SK / securityToken 写进 DSH 凭据存储的
 *      CODEARTS_RESIGN（JSON 字符串）；
 *   2. 把 billion-context.json 的 resign.sdk-hmac-sha256.credentialRef
 *      指向这个凭据名（已有非空值时不覆盖）。
 *
 * 账号文件一变就重新同步，另有定时对账兜底。密钥只进 DSH 凭据存储：
 * 日志、HTTP 状态接口、前端提示里都不会出现密钥内容。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureCredentialRef } from './jsonc.js';

export const name = 'codearts-resign-bridge';
export const inject = ['credentials', 'webServer'];

const CREDENTIAL_REF = 'CODEARTS_RESIGN';
const RESIGN_SCHEME = 'sdk-hmac-sha256';
const STATUS_PATH = '/api/codearts-resign-bridge/status';
const ACCOUNTS_BASENAME = '.codearts-accounts.json';
const DEFAULT_POLL_MS = 45000;
const WATCH_DEBOUNCE_MS = 400;

function readOptions(config) {
  const raw = config && typeof config === 'object' ? config : {};
  const poll = Number(raw.pollMs);
  return {
    ensureBiliConfig: raw.ensureBiliConfig !== false,
    pollMs: Number.isFinite(poll) && poll >= 5000 ? poll : DEFAULT_POLL_MS,
  };
}

function dshHome() {
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim() !== '') return path.resolve(env.trim());
  return path.join(os.homedir(), '.dsh');
}

function accountsPath() {
  return path.join(dshHome(), ACCOUNTS_BASENAME);
}

/** 和 billion-context 自己解析配置文件的规则保持一致。 */
function biliConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? path.resolve(xdg) : path.join(os.homedir(), '.config');
  return path.join(base, 'billion-context');
}

function biliConfigPath() {
  const named = process.env.BILI_CONFIG_FILE;
  if (typeof named === 'string' && named.length > 0) {
    if (named.includes('/') || named.includes('\\') || fs.existsSync(named)) return path.resolve(named);
    return path.join(biliConfigDir(), named + '.json');
  }
  return path.join(biliConfigDir(), 'billion-context.json');
}

function errorText(err) {
  if (err && typeof err.message === 'string') return err.message.slice(0, 300);
  return String(err).slice(0, 300);
}

function writeFileAtomic(file, text) {
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

async function readAccounts(file) {
  let raw;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { missing: true, accounts: [] };
    throw new Error('读取码道账号文件失败：' + errorText(err));
  }
  let data;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error('码道账号文件不是合法 JSON：' + errorText(err));
  }
  const table = data && typeof data.accounts === 'object' && data.accounts !== null ? data.accounts : {};
  const order = Array.isArray(data && data.order) ? data.order : [];
  const seen = new Set();
  const accounts = [];
  for (const id of [...order, ...Object.keys(table)]) {
    if (typeof id !== 'string' || seen.has(id)) continue;
    const acc = table[id];
    if (!acc || typeof acc !== 'object') continue;
    seen.add(id);
    accounts.push({ id, ...acc });
  }
  return { missing: false, accounts };
}

function expiryOf(account) {
  const t = Date.parse(typeof account.expiration === 'string' ? account.expiration : '');
  return Number.isFinite(t) ? t : 0;
}

function pickAccount(accounts, now) {
  const usable = accounts.filter((a) => (
    typeof a.accessKeyId === 'string' && a.accessKeyId !== ''
    && typeof a.secretAccessKey === 'string' && a.secretAccessKey !== ''
  ));
  if (usable.length === 0) return null;
  const storedAt = (a) => {
    const n = Number(a.storedAt);
    return Number.isFinite(n) ? n : 0;
  };
  const live = usable.filter((a) => expiryOf(a) > now);
  const pool = live.length > 0 ? live : usable;
  pool.sort((a, b) => (storedAt(b) - storedAt(a)) || (expiryOf(b) - expiryOf(a)));
  const account = pool[0];
  return { account, expired: expiryOf(account) <= now };
}

function labelOf(account) {
  for (const key of ['label', 'userName', 'userId', 'id']) {
    const v = account[key];
    if (typeof v === 'string' && v !== '') return v;
  }
  return '';
}

function credentialJson(account) {
  const token = typeof account.token === 'string' && account.token !== ''
    ? account.token
    : (typeof account.securityToken === 'string' ? account.securityToken : '');
  return JSON.stringify({
    access_key_id: account.accessKeyId,
    secret_access_key: account.secretAccessKey,
    security_token: token,
  });
}

// ---- 回环请求校验（与 dsh-codearts 同一套判据） ----

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function hostnameOfHost(host) {
  let hostname = host.trim().toLowerCase();
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']');
    return end === -1 ? hostname : hostname.slice(0, end + 1);
  }
  const colon = hostname.lastIndexOf(':');
  if (colon !== -1 && !hostname.slice(0, colon).includes(':') && /^\d+$/.test(hostname.slice(colon + 1))) {
    hostname = hostname.slice(0, colon);
  }
  return hostname;
}

function addressKey(value) {
  let address = value.trim().toLowerCase();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  const zone = address.indexOf('%');
  if (zone !== -1) address = address.slice(0, zone);
  if (address.startsWith('::ffff:') && address.slice(7).includes('.')) address = address.slice(7);
  return address;
}

function hostMatchesLocalAddress(host, localAddress) {
  if (host === undefined || host.trim() === '') return false;
  if (localAddress === undefined || localAddress.trim() === '') return false;
  return addressKey(hostnameOfHost(host)) === addressKey(localAddress);
}

function originIsLoopback(origin) {
  if (origin === undefined || origin.trim() === '') return true;
  try {
    const { hostname } = new URL(origin);
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1';
  } catch {
    return false;
  }
}

function hostIsTrusted(host, localAddress) {
  if (host === undefined || host.trim() === '') return false;
  return LOOPBACK_HOSTS.has(hostnameOfHost(host)) || hostMatchesLocalAddress(host, localAddress);
}

function originIsTrusted(origin, localAddress) {
  if (origin === undefined || origin.trim() === '') return true;
  if (localAddress === undefined || localAddress.trim() === '') return originIsLoopback(origin);
  try {
    const { hostname } = new URL(origin);
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1' || hostMatchesLocalAddress(hostname, localAddress);
  } catch {
    return false;
  }
}

function loopbackRequest(req) {
  const localAddress = req.socket && req.socket.localAddress;
  return hostIsTrusted(req.headers.host, localAddress) && originIsTrusted(req.headers.origin, localAddress);
}

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export function apply(ctx, config) {
  const options = readOptions(config);
  const credentials = ctx.credentials;
  const webServer = ctx.webServer;

  // 状态快照：只放非机密信息，HTTP 接口原样返回
  const status = {
    state: 'starting',          // starting | idle | ok | expired | error
    message: '',
    accountId: null,
    accountLabel: null,
    expiresAt: null,
    syncedAt: null,
    updatedAt: Date.now(),
    bili: { status: 'pending', message: '' },
  };

  function setStatus(patch) {
    Object.assign(status, patch, { updatedAt: Date.now() });
  }

  function ensureBiliConfig() {
    if (!options.ensureBiliConfig) return { status: 'disabled', message: '' };
    const file = biliConfigPath();
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return { status: 'skipped', message: '没有找到 billion-context 配置，跳过' };
      return { status: 'error', message: '读不到 billion-context 配置：' + errorText(err) };
    }
    try {
      const result = ensureCredentialRef(raw, RESIGN_SCHEME, CREDENTIAL_REF);
      if (!result.changed) {
        const untouched = result.note.includes('保持原样') && !result.note.includes('已配置');
        return { status: untouched ? 'skipped' : 'ok', message: result.note };
      }
      writeFileAtomic(file, result.text);
      return { status: 'ok', message: result.note };
    } catch (err) {
      return { status: 'error', message: errorText(err) };
    }
  }

  let chain = Promise.resolve();

  async function doReconcile(reason) {
    // 1) 读码道账号
    let read;
    try {
      read = await readAccounts(accountsPath());
    } catch (err) {
      setStatus({ state: 'error', message: errorText(err) });
      return;
    }
    if (read.missing || read.accounts.length === 0) {
      setStatus({
        state: 'idle', message: '', accountId: null, accountLabel: null, expiresAt: null,
      });
      return;
    }
    const picked = pickAccount(read.accounts, Date.now());
    if (picked === null) {
      setStatus({
        state: 'error',
        message: '码道账号文件里没有可用的 accessKeyId / secretAccessKey，请到 设置 → CodeArts 重新登录',
        accountId: null, accountLabel: null, expiresAt: null,
      });
      return;
    }
    const { account, expired } = picked;

    // 2) 确保 billion-context 的重签配置指向凭据名
    const bili = ensureBiliConfig();

    // 3) 写 DSH 凭据（内容没变就不重复写，避免反复落盘）
    const value = credentialJson(account);
    try {
      const current = await credentials.resolve(CREDENTIAL_REF);
      if (!current || current.value !== value) {
        await credentials.set(CREDENTIAL_REF, value);
      }
    } catch (err) {
      setStatus({
        state: 'error',
        message: '写入 DSH 凭据 ' + CREDENTIAL_REF + ' 失败：' + errorText(err),
        accountId: account.id,
        accountLabel: labelOf(account),
        expiresAt: typeof account.expiration === 'string' ? account.expiration : null,
        bili,
      });
      return;
    }

    setStatus({
      state: expired ? 'expired' : 'ok',
      message: '',
      accountId: account.id,
      accountLabel: labelOf(account),
      expiresAt: typeof account.expiration === 'string' ? account.expiration : null,
      syncedAt: Date.now(),
      bili,
    });
  }

  /** 串行化：同一时刻只跑一次对账，后来的排队。 */
  function reconcile(reason) {
    const next = chain.then(() => doReconcile(reason), () => doReconcile(reason));
    chain = next.catch(() => {});
    return next;
  }

  const handler = async (req, res) => {
    if (req.method !== 'GET') {
      jsonResponse(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!loopbackRequest(req)) {
      jsonResponse(res, 403, { error: 'request-not-trusted' });
      return;
    }
    try {
      const url = new URL(req.url !== undefined ? req.url : '/', 'http://localhost');
      if (url.searchParams.get('force') === '1') await reconcile('force');
      jsonResponse(res, 200, {
        state: status.state,
        message: status.message,
        credentialRef: CREDENTIAL_REF,
        accountId: status.accountId,
        accountLabel: status.accountLabel,
        expiresAt: status.expiresAt,
        syncedAt: status.syncedAt,
        updatedAt: status.updatedAt,
        bili: status.bili,
      });
    } catch (err) {
      jsonResponse(res, 500, { error: errorText(err) });
    }
  };

  ctx.effect(() => {
    let debounce = null;
    let watcher = null;

    reconcile('startup');

    const timer = setInterval(() => { reconcile('poll'); }, options.pollMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      const dir = path.dirname(accountsPath());
      watcher = fs.watch(dir, (_event, filename) => {
        const name = filename === undefined || filename === null ? '' : String(filename).toLowerCase();
        if (name !== '' && name !== ACCOUNTS_BASENAME) return;
        if (debounce !== null) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = null;
          reconcile('accounts-file-changed');
        }, WATCH_DEBOUNCE_MS);
        if (typeof debounce.unref === 'function') debounce.unref();
      });
      watcher.on('error', () => { /* 目录被移走等情况靠定时对账兜底 */ });
    } catch {
      watcher = null;
    }

    const disposeRoute = webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      handler,
    });

    return () => {
      clearInterval(timer);
      if (debounce !== null) clearTimeout(debounce);
      try { watcher && watcher.close(); } catch { /* ignore */ }
      try { disposeRoute && disposeRoute(); } catch { /* ignore */ }
    };
  }, 'codearts-resign-bridge: sync + status route');
}
