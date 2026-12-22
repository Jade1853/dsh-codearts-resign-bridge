// 最小 JSONC 读写工具：只覆盖 billion-context.json 需要的场景——
// 剥注释与尾逗号做解析、定位顶层属性、在根对象里插入或补全 resign 配置。
// 写入走文本编辑，尽量不破坏用户文件里的注释与排版。

function isWs(c) {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}

/** 从 i 开始跳过空白、// 行注释和块注释，返回下一个有意义的字符下标。 */
function skipTrivia(s, i) {
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (isWs(c)) { i++; continue; }
    if (c === '/' && s[i + 1] === '/') {
      while (i < n && s[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2);
      i = e === -1 ? n : e + 2;
      continue;
    }
    break;
  }
  return i;
}

/** s[i] 是双引号：返回字符串结束后的下标（容错未闭合）。 */
function scanStringEnd(s, i) {
  let j = i + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === '\\') { j += 2; continue; }
    if (c === '"') return j + 1;
    j++;
  }
  return s.length;
}

/** 返回值从 i 开始的那个 JSON 值结束后的下标。 */
function scanValueEnd(s, i) {
  i = skipTrivia(s, i);
  if (i >= s.length) return s.length;
  const c = s[i];
  if (c === '"') return scanStringEnd(s, i);
  if (c === '{' || c === '[') {
    let depth = 0;
    let j = i;
    while (j < s.length) {
      j = skipTrivia(s, j);
      if (j >= s.length) return s.length;
      const ch = s[j];
      if (ch === '"') { j = scanStringEnd(s, j); continue; }
      if (ch === '{' || ch === '[') { depth++; j++; continue; }
      if (ch === '}' || ch === ']') {
        depth--;
        j++;
        if (depth === 0) return j;
        continue;
      }
      j++;
    }
    return s.length;
  }
  let j = i;
  while (j < s.length) {
    const ch = s[j];
    if (ch === ',' || ch === '}' || ch === ']' || isWs(ch)) break;
    j++;
  }
  return j;
}

/** 根对象的位置：open 是 '{' 下标，close 是配对的 '}' 下标。 */
function rootObjectRange(text) {
  const open = skipTrivia(text, 0);
  if (text[open] !== '{') return null;
  const end = scanValueEnd(text, open);
  if (end <= open + 1 || text[end - 1] !== '}') return null;
  return { open, close: end - 1 };
}

/** 在 objOpen 指向的对象里找顶层属性 key 的值范围。 */
function findPropertyRange(text, objOpen, key) {
  let i = skipTrivia(text, objOpen + 1);
  while (i < text.length && text[i] !== '}') {
    if (text[i] !== '"') return null;
    const keyEnd = scanStringEnd(text, i);
    let name;
    try { name = JSON.parse(text.slice(i, keyEnd)); } catch { return null; }
    i = skipTrivia(text, keyEnd);
    if (text[i] !== ':') return null;
    const valueStart = skipTrivia(text, i + 1);
    const valueEnd = scanValueEnd(text, valueStart);
    if (name === key) return { valueStart, valueEnd };
    i = skipTrivia(text, valueEnd);
    if (text[i] === ',') i = skipTrivia(text, i + 1);
  }
  return null;
}

/** 根对象内最后一个有意义字符的下标（跳过空白与注释）。 */
function lastSignificantIndex(text, from, to) {
  let i = from;
  let last = -1;
  while (i < to) {
    i = skipTrivia(text, i);
    if (i >= to) break;
    const c = text[i];
    if (c === '"') { i = scanStringEnd(text, i); last = i - 1; continue; }
    last = i;
    i++;
  }
  return last;
}

/** 去掉 // 与 /* *\/ 注释（字符串内的不动）。 */
export function stripJsonc(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      const end = scanStringEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e === -1 ? n : e + 2;
      continue;
    }
    out += c;
    i++;
  }
  // 去尾逗号：逗号后面只剩空白再跟 } 或 ] 的，丢掉逗号
  let result = '';
  i = 0;
  while (i < out.length) {
    const c = out[i];
    if (c === '"') {
      const end = scanStringEnd(out, i);
      result += out.slice(i, end);
      i = end;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < out.length && isWs(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') { i++; continue; }
    }
    result += c;
    i++;
  }
  return result;
}

/** 解析 JSONC 文本。 */
export function parseJsonc(text) {
  return JSON.parse(stripJsonc(text.replace(/^\uFEFF/, '')));
}

/**
 * 确保 config 里存在 resign[scheme].credentialRef。
 * - 已有非空 credentialRef：原样返回（尊重用户已有的配置）
 * - 没有 resign：在根对象末尾文本插入
 * - 有 resign 但缺这一次级键：改写 resign 这个值（resign 内部的注释不保留）
 * 返回 { text, changed, note }
 */
export function ensureCredentialRef(raw, scheme, credentialRef) {
  const source = raw;
  const root = rootObjectRange(source);
  if (root === null) throw new Error('billion-context.json 顶层不是 JSON 对象');

  let data;
  try { data = parseJsonc(source); } catch (err) {
    throw new Error('billion-context.json 解析失败：' + (err && err.message ? err.message : String(err)));
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('billion-context.json 顶层不是 JSON 对象');
  }

  const resign = data.resign;
  if (resign !== undefined && (resign === null || typeof resign !== 'object' || Array.isArray(resign))) {
    return { text: source, changed: false, note: 'resign 不是对象，保持原样' };
  }
  const schemeBlock = resign ? resign[scheme] : undefined;
  if (schemeBlock !== undefined && (schemeBlock === null || typeof schemeBlock !== 'object' || Array.isArray(schemeBlock))) {
    return { text: source, changed: false, note: 'resign.' + scheme + ' 不是对象，保持原样' };
  }
  if (schemeBlock && typeof schemeBlock.credentialRef === 'string' && schemeBlock.credentialRef.trim() !== '') {
    return { text: source, changed: false, note: 'credentialRef 已配置，保持原样' };
  }

  const nextBlock = { ...(schemeBlock || {}), credentialRef };

  if (resign === undefined) {
    const entry = '"resign": ' + JSON.stringify({ [scheme]: nextBlock });
    const first = skipTrivia(source, root.open + 1);
    let text;
    if (first >= root.close) {
      // 空对象：{"providers":{}} 这类，直接在 } 前加一项
      text = source.slice(0, root.close) + '\n  ' + entry + '\n' + source.slice(root.close);
    } else {
      const last = lastSignificantIndex(source, root.open + 1, root.close);
      if (last < 0) {
        text = source.slice(0, root.close) + '\n  ' + entry + '\n' + source.slice(root.close);
      } else {
        const hasComma = source[last] === ',';
        text = source.slice(0, last + 1)
          + (hasComma ? '' : ',')
          + '\n  ' + entry
          + source.slice(last + 1);
      }
    }
    return { text, changed: true, note: '已添加 resign.' + scheme + '.credentialRef' };
  }

  const prop = findPropertyRange(source, root.open, 'resign');
  if (prop !== null) {
    const nextResign = { ...resign, [scheme]: nextBlock };
    const text = source.slice(0, prop.valueStart) + JSON.stringify(nextResign) + source.slice(prop.valueEnd);
    return { text, changed: true, note: '已补全 resign.' + scheme + '.credentialRef' };
  }
  // 理论上走不到：解析出来有 resign，但扫描没找到。退化处理，重新序列化整个文件。
  const text = JSON.stringify({ ...data, resign: { ...resign, [scheme]: nextBlock } }, null, 2) + '\n';
  return { text, changed: true, note: '已重写 billion-context.json（原注释未保留）' };
}
