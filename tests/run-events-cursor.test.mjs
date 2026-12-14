// tests/run-events-cursor.test.mjs —— 回归：事件流是游标分页，不是一次拉到底
//
// 真实故障（2026-12-14）：上游第一批只给 context/model + `: ping` 就断开，
// 正文在 after=2 之后。旧 readEvents 只读第一批，Claude 收到 200 + 空正文 + finish:stop。
import test from "node:test"
import assert from "node:assert/strict"

import { readEvents } from "../src/infinall-api.mjs"

/** 把一批 SSE 文本包成一次性 Response（fetchImpl 每次调用给一个新 Response）。 */
const sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })

const batch = (lines) => lines.map((l) => `${l}\n`).join("") + "\n"

test("readEvents：游标分批 —— 第一批无正文，按 id 推进后拿到正文与结束帧", async () => {
  const requests = []
  const batches = [
    // 第一批：context/model + ping（就是线上那批 342 字节）
    batch([
      "id: 1",
      'data: {"type":"context","used":3150}',
      "",
      "id: 2",
      'data: {"type":"model","model":"claude-fable-5-2"}',
      "",
      ": ping",
    ]),
    // 第二批：空批（只有 ping），必须继续 poll
    batch([": ping"]),
    // 第三批：正文 + run_end
    batch([
      "id: 3",
      'data: "你好"',
      "",
      "id: 4",
      'data: {"type":"credits","used":1.5}',
      "",
      "id: 5",
      'data: {"type":"run_end","status":"completed"}',
      "",
      "data: [DONE]",
    ]),
  ]
  const fetchImpl = async (url) => {
    requests.push(Number(url.match(/after=(\d+)/)[1]))
    return sse(batches[requests.length - 1])
  }

  const got = []
  for await (const ev of readEvents({ access: "t", runId: "r", fetchImpl, pollMs: 1 })) got.push(ev)

  assert.deepEqual(requests, [0, 2, 2], "第一批 after=0 → 游标推进到 2；空批 after 不变，再取一次")
  assert.deepEqual(
    got.map((e) => e.kind),
    ["context", "model", "text", "credits", "end"],
    "正文与结束帧来自后续批次，必须都拿到",
  )
  assert.equal(got[2].value, "你好")
})

test("readEvents：run_end 非成功状态要上报 error，不能再静默收成空回复", async () => {
  const text = batch([
    "id: 1",
    'data: {"type":"run_end","status":"error"}',
    "",
    "data: [DONE]",
  ])
  const got = []
  for await (const ev of readEvents({ access: "t", runId: "r", fetchImpl: async () => sse(text) })) got.push(ev)
  assert.deepEqual(
    got.map((e) => e.kind),
    ["error"],
  )
  assert.match(got[0].value.message, /error/)
})

test("readEvents：连续空批超过上限要抛 504，不能无限轮询", async () => {
  const empty = batch([": ping"])
  let calls = 0
  await assert.rejects(
    (async () => {
      for await (const _ of readEvents({ access: "t", runId: "r", fetchImpl: async () => {
        calls += 1
        return sse(empty)
      }, pollMs: 1, maxEmpty: 3 })) {
        // no-op
      }
    })(),
    (e) => e.status === 504,
  )
  assert.equal(calls, 4, "maxEmpty=3，第 4 批空数据时 emptyStreak=4>3 触发")
})

test("readEvents：带 signal 中止时抛错", async () => {
  const ac = new AbortController()
  const empty = batch([": ping"])
  const pending = (async () => {
    const got = []
    for await (const ev of readEvents({
      access: "t",
      runId: "r",
      fetchImpl: async () => sse(empty),
      signal: ac.signal,
      pollMs: 1,
    })) got.push(ev)
    return got
  })()
  setTimeout(() => ac.abort(), 10)
  await assert.rejects(pending)
})
