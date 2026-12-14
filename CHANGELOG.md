# 更新记录

## 0.1.3 — 2026-12-14

### 补丁：保活心跳默认开启，并修掉「一开就掉号」的 bug

accessToken 15 分钟过期。只靠聊天触发刷新，隔一阵不用就会掉登录 —— 这轮「被踢下线」的直接原因
就是 refresh token 被吊销，而插件里本有的 `heartbeat`（每 10 分钟主动刷一次）却是默认关的。

但原实现**打开会更糟**，所以这次一并修掉：
- 旧实现在闭包里捕获登录时的 refresh_token，每拍都拿它去刷。refresh_token 每次刷新都轮换，
  第二拍就是在用已作废的旧 token → 服务端判 reuse → `REFRESH_TOKEN_REVOKED` → 整族吊销。
  现在每拍从磁盘缓存读当前最新 token，轮换后写回宿主。
- 旧实现按 token 建 Map 存心跳，loader 每次拿到新 token 又会起一份，多份心跳互刷。
  现在全局只留一份。
- 凭据真被吊销时心跳自动停止并清缓存，不再每 10 分钟拿死 token 打 401；网络抖动 / 429 则保留 token 继续。
- `heartbeat` 默认改为开（只有显式写 false 才关），选项说明同步更新。

新增 `tests/heartbeat.test.mjs` 六条回归：用最新 token、空缓存回退、轮换写回宿主、
无轮换不落盘、连续三拍跟着轮换走、错误外抛交给上层判停。全量 441 测试 + 45 项检查通过。

> 注意：本次修复**不能救回已经被吊销的 token**。被踢后仍需重新登录一次，
> 新 token 才会被正确保活。

## 0.1.2 — 2026-12-14

### 补丁：对话读不到响应（200 空正文）——事件流是游标分页，旧实现只读第一批

现象：Claude 里每次对话 magpie 都回 200，但正文为空、`completion_tokens: 0`、`finish_reason: stop`；
`~/.config/magpie/usage.jsonl` 里全是 `out=0`。

根因：上游 `GET /runs/<id>/events?after=N` 是**游标分页**，每次只返回 `id > N` 的那一批就断开 ——
典型第一批只有 `context` / `model` + `: ping`（实测 342 字节），正文、`credits`、`run_end` 都在
`after=2` 之后。`readEvents()` 旧实现只请求一次，读完第一批就 return，正文全丢。
另外上游的 `{"type":"error","message":"All AI models are busy"}` 后面跟的 `run_end status:error`
也被当成正常 `end` 静默收尾 —— 用户看到的就是空回复，而不是明确的错误。

修复：
- `readEvents()` 改为游标轮询：解析 SSE 的 `id:` 推进 after，空批（只有 ping）按 1.2s 重取，
  直到 `[DONE]` / `run_end`；有总批次（150）和连续空批（30）上限，支持 signal 中止。
- `run_end` 非成功状态（error/cancelled/timeout）转成 `error` 事件上报，宿主可换号重试，
  不再静默收成空回复。
- 新增 `tests/run-events-cursor.test.mjs` 四条回归（分批游标、空批、错误态、中止）。

### 补丁：`isCredentialDead` 漏定义导致「无法登录」

0.1.1 的 `callback()` 在缓存命中刷新失败时调用了 `isCredentialDead()`，但仓库里从来没有定义它 ——
只要刷新一失败（401、限流、网络抖动），catch 自己先抛 `ReferenceError`，被外层 catch 收成
`{ type: "failed", error: "isCredentialDead is not defined" }`，用户看到的就是「无法登录」。
本次补上定义：仅 `status === 401` 或错误里含 `REFRESH_TOKEN_REVOKED` / `invalid_grant` 才算凭据死亡、才清缓存；
429 / 403 / 网络错误一律保留 token。新增 `tests/login-failure.test.mjs` 回归。

### 「登录未完成：sign-in gave nothing to finish it with」的真正原因

宿主二进制里的判定是：`if (typeof a?.callback !== "function") return { ok: false, error: "${provider}'s sign-in gave nothing to finish it with" }`。
magpie 的 oauth 契约要求 `authorize()` 返回 **`{ url, method, callback }`**，`callback()` 里再交出
`{ type: "success", access, refresh, expires, accountId, uid }`。旧版直接 `return 凭据对象`，没有 `callback` ——
所以浏览器登录**从来没成功过**，此前卡片上的登录态都是手工写进 `plugin-auth.json` 的。

- `authorize()` 改为返回 `{ url: LOGIN_URL, method: "auto", instructions, callback }`
- `callback()` 里把「缓存命中 → 浏览器抓 cookie → 换 token」做完，返回 `{ ...oauthResult(...), type: "success" }`
  （顺序要紧：`oauthResult()` 自带 `type:"oauth"`，必须先展开再把 `type:"success"` 盖上去）

### 一次限流就把 refresh_token 扔了，之后永久 `REFRESH_TOKEN_REVOKED`

`authorize()` 的 catch 原来无条件 `clearCachedToken()`，连 429 / 网络抖动 / CloudFront 403 也算。
一次限流 = 可用的 token 被删 = 只能重登。新增 `isCredentialDead()`：只有 401 或
`REFRESH_TOKEN_REVOKED` / `invalid_grant` 才清缓存，其余原样保留。

### refresh_token 轮换缺单飞，并发两次整族失效

`exchangeToken` 每次刷新都轮换。同一个 token 被并发换两次 → 第二次拿旧的打 → 服务端判 reuse →
**整族 revoke**（日志里 09:13~14:15 每 30 分钟一条 `REFRESH_TOKEN_REVOKED` 就是这个）。
新增 `exchangeOnce()`：同一 token 同时只换一次，成功后立即落盘 `~/.cache/magpie/infinall-login.json`。
`auth.refresh` 钩子也改成 `exchangeOnce` + `writeCachedToken`（原来只把新 token 返回给宿主、不落盘，两边会漂移）。

测试 428 全过。
## 0.1.0 — 2026-12-09

**首个版本：把 Infinall 经本地桥接进 magpie**

- 供应商 `infinall`，`type: "api"`（粘贴 bridge_key，不写 `authorize` —— 宿主不会给它输入）
- 7 个模型静态声明：Claude Opus 5.5 / Fable 5.2 / Sonnet 5.5、GPT-6.2 Astra / Sol、GLM 5.3、Kimi K3.1 Pro
- `tool_call: true` —— 桥把 OpenAI `tools` 翻译成 prompt 级 shim，模型吐 ```tool_call 块再转回 OpenAI `tool_calls`
- `loader` 纯本地：解析 `bridge_key` 或 `bridge_key@http://host:port/v1`，把 ECONNREFUSED 变成「先启动桥」的 503
- `usage` 显示桥的 `/healthz` 状态（3 秒超时，不花 credits）；没有真实额度读数，所以只给 text-only 窗口
- 错误分流：桥 401 → 账号失效；404 → 模型不存在；429 → 限流带 retry-after；5xx → 503 可换号重试

### 逆向依据（app.infinall.ai 的 41 个 JS chunk）

```
POST /api/v1/auth/refresh            Cookie: refresh_token → { data: { accessToken } }，Set-Cookie 轮换
POST /api/v1/chat/api/chat           multipart → { run_id }
GET  /api/v1/chat/api/runs/<id>/events?after=<cursor>   SSE
```

- 事件类型 22 种，其中 `credits`（本条实际消耗）、`model`（实际路由）、`context`（上下文用量）、`run_end`/`error` 最关键
- 上游把 `history` 当 multipart 字段收，所以**上下文由客户端决定**（不是服务端记忆）
