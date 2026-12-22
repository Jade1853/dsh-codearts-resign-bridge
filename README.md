# dsh-codearts-resign-bridge（码道凭据同步）

码道（CodeArts）插件的登录令牌每两小时刷新一次，刷新时 `accessKeyId`、`secretAccessKey`、`securityToken` 会一起换新。
本地代理 billion-context 给码道的签名请求做重签时需要这三个值，本插件负责把它们一直保持为最新，并把 billion-context 的重签凭据指向它们。

## 它做什么

1. 读取码道插件写在本机的账号文件 `~/.dsh/.codearts-accounts.json`，挑一个没用过期、最近更新的账号。
2. 把它的 `accessKeyId / secretAccessKey / token(securityToken)` 拼成 JSON，写进 DSH 凭据存储里的 `CODEARTS_RESIGN`。
3. 如果 `~/.config/billion-context/billion-context.json` 里还没有 `resign["sdk-hmac-sha256"].credentialRef`，就加上，值为 `CODEARTS_RESIGN`。已有非空值时不覆盖。

账号文件一变就同步（`fs.watch`，防抖 400ms），另有 45 秒一次的定时对账兜底。凭据内容没变时不会重复写文件。

## 界面上的样子

平常什么都不显示。只有两种情况会在输入框下方的状态栏多出一行小字（红/黄圆点 + 一句话）：

- 码道登录过期：`码道登录已过期，请到 设置 → CodeArts 重新登录`
- 同步出问题：`码道凭据同步失败：<原因>`

不会弹出通知、不会改动你正在输入的内容。

## 前提

- 已安装并登录 `dsh-codearts` 插件（插件的后台进程会自己刷新账号文件）。
- 本机有 `billion-context` 插件且用了 `sdk-hmac-sha256` 重签。

## 安装 / 更新

```bash
# 用 plugin_manager 安装这个目录（绝对路径）
plugin_manager action="install_bundle" target="D:\\DEEPSEEK\\码道凭据同步插件"
# 之后改了文件，触发一次重载（enabled:true）
plugin_manager action="set_plugin" target="dsh-codearts-resign-bridge" enabled=true
```

## 自定义配置

`cordis.patch.yml` 里：

- `ensureBiliConfig`（默认 `true`）：要不要自动去改 `billion-context.json`。设为 `false` 就只写凭据不碰代理配置。
- `pollMs`（默认 `45000`，最小 `5000`）：定时对账间隔。

## 排错

- 状态接口：`GET http://127.0.0.1:<DSH端口>/api/codearts-resign-bridge/status`，返回 `state`（`ok`/`expired`/`idle`/`error`）、`message`、`accountLabel`、`expiresAt`、`syncedAt`。
  加 `?force=1` 立刻重新对账一次。
- 想立刻看效果：登录码道后直接发消息即可，插件启动时已经对过账。
- 关掉本插件后不再同步；码道令牌一换，billion-context 的重签会再次失败（400），这是预期行为。

## 安全

密钥只写进 DSH 凭据存储 `~/.dsh/.credentials.yaml` 的 `CODEARTS_RESIGN` 一项；日志、状态接口、界面文案里都不会出现密钥内容。
