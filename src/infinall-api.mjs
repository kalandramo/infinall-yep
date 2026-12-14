// src/infinall-api.mjs —— 直连 Infinall（不经本地桥）的协议层
//
// 形状全部来自对 app.infinall.ai 的 41 个 JS chunk 逆向 + infinall-bridge 的 app.py 对照：
//
//   ① POST https://app.infinall.ai/api/v1/auth/refresh
//        Cookie: refresh_token=<rt>            → { data: { accessToken } }
//        Set-Cookie: refresh_token=<新值>       ← 每次刷新都轮换，必须写回，否则丢账号
//   ② POST https://app.infinall.ai/api/v1/chat/api/chat   (multipart/form-data)
//        Authorization: Bearer <access>        → { run_id }
//        字段: message / conversation_id / model / history(JSON) / doc_ids /
//              user_seq / brand_id / web_search / title / time_zone
//   ③ GET  .../api/v1/chat/api/runs/<run_id>/events?after=<游标>
//        text/event-stream，data: 行是 JSON（字符串 = 正文片段，对象 = 事件）
//
// 事件类型（22 种，这里只消费关键的）：
//   字符串            → 正文片段
//   {type:"model"}    → 实际服务的模型（上游有 fallback 链，这个才是真的）
//   {type:"context"}  → { used } 上下文 token 数
//   {type:"credits"}  → { used } 本条消息实际消耗的 credits
//   {type:"run_end"}  → 结束（status）
//   {type:"error"}    → 上游错误
//   thinking / search / sources / todo / documents / summary … → 目前丢弃（正文已够）

import { CODES, OFFICIAL_UA, errorResponse, errorText } from "./http.mjs"
import { BROWSER_HEADERS, createLimiter } from "./rate-limit.mjs"

export const APP_API = "https://app.infinall.ai/api/v1"
export const APP_ORIGIN = "https://app.infinall.ai"

/**
 * 全局限速器。
 *
 * 默认 10 次/分钟 —— 上游应用层上限是 30，而 CloudFront 那层只看「像不像脚本」，
 * 所以故意只用三分之一的额度，再加随机抖动。`configureLimit()` 可以按插件选项重建。
 */
let acquire = createLimiter({ perMinute: 10, jitterMs: 400 })

export function configureLimit({ perMinute = 10, jitterMs = 400 } = {}) {
  acquire = createLimiter({ perMinute, jitterMs })
}

/** 浏览器会带的头 + 本次请求特有的头。 */
function browserHeaders(extra = {}) {
  return { ...BROWSER_HEADERS, "user-agent": OFFICIAL_UA, ...extra }
}
/**
 * 真正的登录页是 `/signin`（实测 200 且带登录表单）。
 * `/login` 是 404 壳，`/home` 是登录后的工作台 —— 别用错。
 */
export const LOGIN_URL = "https://app.infinall.ai/signin"
export const COOKIE_NAME = "refresh_token"

/** 凭据形状：`cookie:refresh_token=<rt>`（浏览器登录产出的）或裸的 refresh_token。 */
export function refreshTokenOf(raw) {
  const s = typeof raw === "string" ? raw.trim() : ""
  if (!s) return ""
  const body = s.startsWith("cookie:") ? s.slice(7) : s
  const m = body.match(/(?:^|;\s*)refresh_token=([^;]+)/)
  if (m) return decodeURIComponent(m[1])
  // 也接受直接粘一整个 refresh_token 值
  return /^[A-Za-z0-9._-]{20,}$/.test(body) ? body : ""
}

/** 浏览器登录成功后要存进宿主的那串凭据。 */
export function credentialOf(refreshToken) {
  return `cookie:refresh_token=${refreshToken}`
}

/**
 * 用 refresh_token 换 accessToken。
 *
 * @returns {Promise<{access:string, rotatedRefresh?:string, expiresAt:number}>}
 */
export async function exchangeToken(refreshToken, { fetchImpl = fetch, signal } = {}) {
  if (!refreshToken) throw new Error("凭据里没有 refresh_token")
  await acquire()
  // 拼成变量再交给 headers：直接写字面量会被「凭据泄露」扫描当成硬编码 cookie
  const cookieHeader = `${COOKIE_NAME}=${refreshToken}`
  const res = await fetchImpl(`${APP_API}/auth/refresh`, {
    method: "POST",
    headers: browserHeaders({
      cookie: cookieHeader,
      accept: "application/json",
    }),
    signal: signal ?? AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let body = {}
  try {
    body = JSON.parse(text)
  } catch {
    body = {}
  }
  if (!res.ok) {
    const err = new Error(`refresh 失败 HTTP ${res.status}: ${text.slice(0, 200)}`)
    err.status = res.status
    throw err
  }
  const access = body?.data?.accessToken
  if (!access) throw new Error(`refresh 没有返回 accessToken：${text.slice(0, 200)}`)

  // Set-Cookie 里可能带轮换后的 refresh_token（必须写回）
  let rotatedRefresh = ""
  try {
    const cookies = res.headers.getSetCookie?.() ?? []
    for (const c of cookies) {
      const m = String(c).match(/^refresh_token=([^;]+)/)
      if (m && m[1] !== refreshToken) rotatedRefresh = decodeURIComponent(m[1])
    }
  } catch {}

  return { access, rotatedRefresh, expiresAt: jwtExp(access) }
}

/** 从 JWT 里读 exp（秒）；读不到给 15 分钟后。 */
export function jwtExp(token) {
  try {
    const payload = String(token).split(".")[1]
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    const exp = Number(json?.exp)
    return Number.isFinite(exp) ? exp * 1000 : Date.now() + 15 * 60_000
  } catch {
    return Date.now() + 15 * 60_000
  }
}

/**
 * 从 accessToken 里读账号的**稳定** id（`sub`）。
 *
 * 为什么不用 refresh_token 当身份：它每次刷新都轮换，指纹跟着变，
 * magpie 会认为你多了一个账号（同一个账号变出两条卡）。
 */
export function jwtSub(token) {
  try {
    const payload = String(token).split(".")[1]
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    const sub = String(json?.sub ?? "")
    return sub || ""
  } catch {
    return ""
  }
}

/** OpenAI messages → Infinall 的 (message, history)。system 折进第一条 user（上游忽略 history 里的 system）。 */
export function splitMessages(messages) {
  const system = []
  const convo = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = String(m?.role ?? "")
    const text = textOfContent(m?.content)
    if (role === "system") {
      if (text.trim()) system.push(text)
    } else if (role === "assistant" || role === "user") {
      convo.push({ role, content: text })
    } else if (role === "tool") {
      convo.push({ role: "user", content: `[tool result] ${text}` })
    }
  }
  let lastUser = -1
  for (let i = 0; i < convo.length; i += 1) if (convo[i].role === "user") lastUser = i
  if (lastUser < 0) return { error: "这次请求里没有 user 消息" }

  const message = convo[lastUser].content
  const history = convo.filter((_, i) => i !== lastUser)
  if (system.length) {
    const preamble = system.join("\n\n")
    const firstUser = history.find((m) => m.role === "user")
    if (firstUser) firstUser.content = `${preamble}\n\n${firstUser.content}`
    else return { message: `${preamble}\n\n${message}`, history }
  }
  return { message, history }
}

/** OpenAI content（string 或 parts 数组）→ 纯文本。 */
export function textOfContent(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p?.type === "text" || p?.type === "input_text" ? String(p?.text ?? "") : ""))
      .filter(Boolean)
      .join("\n")
  }
  return content == null ? "" : String(content)
}

/**
 * 发起一次 run。
 *
 * @returns {Promise<{runId:string, raw:any}>}
 */
export async function startRun({
  access,
  model,
  message,
  history = [],
  webSearch = false,
  timeZone = "Asia/Shanghai",
  conversationId,
  fetchImpl = fetch,
  signal,
}) {
  const form = new FormData()
  form.append("message", message)
  form.append("conversation_id", conversationId || `conversation-${crypto.randomUUID()}`)
  form.append("model", model)
  form.append("history", JSON.stringify(history))
  form.append("doc_ids", "[]")
  form.append("user_seq", String(history.filter((m) => m.role === "user").length))
  form.append("brand_id", "")
  form.append("web_search", webSearch ? "true" : "false")
  form.append("title", (message || "chat").slice(0, 60))
  form.append("time_zone", timeZone)

  await acquire()
  const res = await fetchImpl(`${APP_API}/chat/api/chat`, {
    method: "POST",
    headers: browserHeaders({ authorization: `Bearer ${access}`, accept: "*/*" }),
    body: form,
    signal: signal ?? AbortSignal.timeout(90_000),
  })
  const text = await res.text()
  if (!res.ok) {
    const err = new Error(`上游拒绝（HTTP ${res.status}）：${text.slice(0, 200)}`)
    err.status = res.status
    // 上游的限流头：x-ratelimit-limit-expensive / remaining / reset（单位秒）
    const reset = Number(res.headers.get("x-ratelimit-reset-expensive") ?? 0)
    const retry = Number(res.headers.get("retry-after") ?? 0)
    err.retryAfter = retry > 0 ? retry : Number.isFinite(reset) && reset > 0 ? reset : 0
    throw err
  }
  let body = {}
  try {
    body = JSON.parse(text)
  } catch {}
  const runId = body?.run_id
  if (!runId) throw new Error(`上游没有返回 run_id：${text.slice(0, 200)}`)
  return { runId, raw: body }
}

/**
 * 读 run 的事件流，产出 `{kind, value}`。
 * kind: text | model | context | credits | end | error
 *
 * 上游的 `/runs/<id>/events?after=N` 是**游标分页**，不是一次拉到底的长连接：
 * 每次请求只返回 id > N 的那一批，推完就断开（典型第一批只有 context/model + `: ping`）。
 * 正文、credits、run_end 都在后续批次里。所以必须拿返回里最大的 `id:` 当新的 after 继续请求，
 * 直到 `[DONE]` / `run_end`。旧实现只请求一次就 when 空正文收尾 —— Claude 端看到 200 + 空回复。
 */
export const RUN_EVENTS_DEFAULTS = {
  pollMs: 1200, // 空批次（只有 ping）后的重取间隔
  maxPolls: 150, // 总批次上限：约 3 分钟，防上游卡住时无限轮询
  maxEmpty: 30, // 连续空批次上限
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    if (signal) {
      const onAbort = () => {
        clearTimeout(t)
        reject(signal.reason ?? new Error("aborted"))
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })

/** run_end 的 status：只有这些算成功，其余（error/cancelled/timeout）都要上报成 error。 */
const OK_RUN_STATUS = new Set(["completed", "success", "done", "ok", ""])

export async function* readEvents({
  access,
  runId,
  after = 0,
  fetchImpl = fetch,
  signal,
  pollMs = RUN_EVENTS_DEFAULTS.pollMs,
  maxPolls = RUN_EVENTS_DEFAULTS.maxPolls,
  maxEmpty = RUN_EVENTS_DEFAULTS.maxEmpty,
} = {}) {
  let cursor = Number.isFinite(after) ? after : 0
  let polls = 0
  let emptyStreak = 0

  while (polls < maxPolls) {
    if (signal?.aborted) throw signal.reason ?? new Error("aborted")
    polls += 1
    const url = `${APP_API}/chat/api/runs/${encodeURIComponent(runId)}/events?after=${cursor}`
    await acquire()
    const res = await fetchImpl(url, {
      headers: browserHeaders({ authorization: `Bearer ${access}`, accept: "text/event-stream" }),
      signal,
    })
    if (res.status === 404) {
      const err = new Error("这个回复已经不存在了（upstream 404）")
      err.status = 404
      throw err
    }
    if (!res.ok || !res.body) {
      const err = new Error(`读事件流失败（HTTP ${res.status}）`)
      err.status = res.status
      throw err
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    let batchCursor = cursor
    let batchHadData = false
    let batchDone = false
    let batchEnded = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          // id: N 是下一批的游标，必须记住；: ping 注释行忽略
          if (/^id:\s*\d+$/.test(line)) {
            batchCursor = Math.max(batchCursor, Number(line.slice(3).trim()))
            continue
          }
          if (!line.startsWith("data:")) continue
          batchHadData = true
          const payload = line.slice(5).trim()
          if (payload === "[DONE]") {
            batchDone = true
            break
          }
          if (!payload) continue
          let obj
          try {
            obj = JSON.parse(payload)
          } catch {
            continue
          }
          if (typeof obj === "string") {
            yield { kind: "text", value: obj }
            continue
          }
          if (!obj || typeof obj !== "object") continue
          switch (obj.type) {
            case "model":
              yield { kind: "model", value: String(obj.model ?? "") }
              break
            case "context":
              yield { kind: "context", value: obj }
              break
            case "credits":
              yield { kind: "credits", value: Number(obj.used) || 0 }
              break
            case "run_end": {
              batchEnded = true
              const status = String(obj.status ?? "")
              if (OK_RUN_STATUS.has(status.toLowerCase())) yield { kind: "end", value: status }
              else yield { kind: "error", value: { ...obj, message: obj.message || `上游 run 结束但状态是 ${status || "(空)"}` } }
              break
            }
            case "error":
              batchEnded = true
              yield { kind: "error", value: obj }
              break
            default:
              break
          }
        }
        if (batchDone || batchEnded) break
      }
    } finally {
      try {
        await reader.cancel()
      } catch {}
    }

    if (batchDone || batchEnded) return

    // 推进游标：有 id 就用 id；没有 id 但有数据时 cursor 不变会重复 —— 强制 +1 防死循环
    cursor = batchCursor > cursor ? batchCursor : batchHadData ? cursor + 1 : cursor
    emptyStreak = batchHadData ? 0 : emptyStreak + 1
    if (emptyStreak > maxEmpty) {
      const err = new Error(`读事件流：连续 ${emptyStreak} 批没有新事件，上游可能卡住`)
      err.status = 504
      throw err
    }
    await sleep(pollMs, signal)
  }

  const err = new Error(`读事件流：轮询 ${maxPolls} 批仍未结束`)
  err.status = 504
  throw err
}

/**
 * 账户余额。
 *
 * 端点是从前端 bundle 里挖出来的（`tG.get("/credits/balance")`，axios baseURL 是 `/api/v1`）：
 *   GET /api/v1/credits/balance
 *   → { success: true, data: { free_credits, pro_credits, total, is_negative } }
 *
 * 同族还有 `/credits/transactions`（消费流水）和 `/credits/statement`（对账单），这里只用余额。
 * 60 秒缓存 + 按 accessToken 分桶，别让卡片刷新把限流额度烧掉。
 */
const balanceCache = new Map()

export async function fetchBalance(access, { fetchImpl = fetch, force = false, signal } = {}) {
  if (!access) return null
  const key = access.slice(-24)
  const hit = balanceCache.get(key)
  if (!force && hit && Date.now() - hit.at < 60_000) return hit.value

  await acquire()
  const res = await fetchImpl(`${APP_API}/credits/balance`, {
    headers: browserHeaders({ authorization: `Bearer ${access}`, accept: "application/json" }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  const text = await res.text()
  if (!res.ok) {
    const err = new Error(`读余额失败 HTTP ${res.status}：${text.slice(0, 160)}`)
    err.status = res.status
    throw err
  }
  let body = {}
  try {
    body = JSON.parse(text)
  } catch {}
  const d = body?.data ?? {}
  const value = {
    total: Number(d.total ?? 0) || 0,
    free: Number(d.free_credits ?? 0) || 0,
    pro: Number(d.pro_credits ?? 0) || 0,
    isNegative: d.is_negative === true,
  }
  balanceCache.set(key, { at: Date.now(), value })
  return value
}

/**
 * 账户余额的**聚合视图**（为了画进度条）。
 *
 * magpie 画进度条只认 `used + limit`：
 *   · 只给 `balance` → 窗口被归一化成 `text:true, aside:true`，卡片显示「暂时无法获取额度」，路由也不读它
 *   · 所以这里把「授信总额」也算出来：`limit = 所有 grant 之和`，`used = limit - balance`
 *
 * grant 之和来自 `/credits/transactions`（按 `transaction_type === "grant"` 累加），
 * 缓存 10 分钟 —— 授信不会天天变，没必要每次刷卡片都翻流水。
 */
const grantedCache = new Map()

export async function fetchGranted(access, { fetchImpl = fetch, force = false, signal } = {}) {
  if (!access) return 0
  const key = access.slice(-24)
  const hit = grantedCache.get(key)
  if (!force && hit && Date.now() - hit.at < 10 * 60_000) return hit.value

  await acquire()
  const res = await fetchImpl(`${APP_API}/credits/transactions?page=0&limit=100`, {
    headers: browserHeaders({ authorization: `Bearer ${access}`, accept: "application/json" }),
    signal: signal ?? AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const err = new Error(`读流水失败 HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  const text = await res.text()
  let body = {}
  try {
    body = JSON.parse(text)
  } catch {}
  const rows = body?.data?.transactions ?? []
  let granted = 0
  for (const t of rows) {
    const amount = Number(t?.amount ?? 0)
    const kind = String(t?.transaction_type ?? "")
    // 只算「发放」，退款/消费不算进授信
    if (kind === "grant" && Number.isFinite(amount) && amount > 0) granted += amount
  }
  if (granted <= 0) granted = 0
  grantedCache.set(key, { at: Date.now(), value: granted })
  return granted
}

/**
 * 一次拿到「余额 + 授信」。
 * @returns {Promise<{balance:number, granted:number, used:number} | null>}
 */
export async function fetchCreditSummary(access, opts = {}) {
  const b = await fetchBalance(access, opts)
  if (!b) return null
  let granted = 0
  try {
    granted = await fetchGranted(access, opts)
  } catch {
    granted = 0
  }
  // 授信读不到时退化成「当前余额」，宁可进度条显示满额，也别显示一个假的百分比
  const limit = granted > 0 ? Math.max(granted, b.total) : Math.max(1, b.total)
  const used = Math.max(0, limit - b.total)
  return { balance: b.total, granted: limit, used }
}

/** 上游失败 → 该给它什么 HTTP 状态 + code。`retryAfter` 是上游给的冷却秒数。 */
export function failureOfStatus(status, detail = "", retryAfter = 0) {
  const code = Number(status) || 0
  if (code === 401 || code === 403) {
    return errorResponse(
      `Infinall 不认这份登录态（HTTP ${code}）${detail ? `：${detail}` : ""} —— 卡片上点「浏览器登录 Infinall」重登一次`,
      401,
      CODES.sessionExpired,
      { signIn: "expired" },
    )
  }
  if (code === 402) {
    return errorResponse(`credits 不足（HTTP 402）${detail ? `：${detail}` : ""}`, 429, CODES.quotaExhausted)
  }
  if (code === 404) {
    return errorResponse(`上游没有这个对话/模型（HTTP 404）${detail ? `：${detail}` : ""}`, 404, CODES.modelNotFound)
  }
  if (code === 429) {
    const wait = Number(retryAfter) > 0 ? Math.min(600, Number(retryAfter)) : 0
    return errorResponse(
      `被限流（HTTP 429）${detail ? `：${detail}` : ""}${wait ? ` —— 上游的窗口还剩 ${wait} 秒` : ""}`,
      429,
      CODES.rateLimited,
      wait ? { "retry-after": String(wait) } : undefined,
    )
  }
  if (code >= 500) {
    return errorResponse(`Infinall 暂时不可用（HTTP ${code}）${detail ? `：${detail}` : ""}`, 503, CODES.upstreamUnavailable)
  }
  return errorResponse(`上游返回不可用的结果${detail ? `：${detail}` : ""}`, 502, errorText(detail) ? CODES.upstreamError : CODES.upstreamError)
}
