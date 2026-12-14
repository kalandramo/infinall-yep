// tests/heartbeat.test.mjs —— 保活心跳：每拍用最新 token、轮换写回宿主
import test from "node:test"
import assert from "node:assert/strict"

import { _internal } from "../index.mjs"

const { heartbeatBeat } = _internal

test("heartbeatBeat：从磁盘缓存读当前 token，不用登录时的旧值", async () => {
  let used
  const refresh = async (token) => {
    used = token
    return { access: "acc-2", expiresAt: Date.now() + 900_000 }
  }
  await heartbeatBeat({
    refreshToken: "OLD-LOGIN-TOKEN", // 模拟闭包里残留的初始值
    currentTokenOf: () => "CURRENT-FROM-DISK", // 真实来源是磁盘缓存
    refresh,
  })
  assert.equal(used, "CURRENT-FROM-DISK", "拿旧 token 去刷会判 reuse → 整族吊销")
})

test("heartbeatBeat：缓存为空时回退到传入的 token", async () => {
  let used
  await heartbeatBeat({
    refreshToken: "FALLBACK",
    currentTokenOf: () => "",
    refresh: async (token) => {
      used = token
      return { access: "acc", expiresAt: Date.now() + 900_000 }
    },
  })
  assert.equal(used, "FALLBACK")
})

test("heartbeatBeat：轮换后同步写回宿主 auth", async () => {
  const sets = []
  const ctx = {
    client: {
      auth: {
        set: async (req) => {
          sets.push(req)
        },
      },
    },
  }
  await heartbeatBeat({
    ctx,
    auth: { type: "oauth", user: "me", other: "kept" },
    refreshToken: "old",
    currentTokenOf: () => "old",
    refresh: async () => ({ access: "acc", expiresAt: Date.now() + 900_000, rotatedRefresh: "new" }),
  })
  assert.equal(sets.length, 1)
  assert.equal(usedAccess(sets[0]), "new")
  assert.equal(sets[0].body.other, "kept", "写回时保留宿主原有字段")
  assert.equal(sets[0].body.type, "oauth")
})

test("heartbeatBeat：没有轮换就不写宿主（避免无谓落盘）", async () => {
  let setCalled = false
  await heartbeatBeat({
    ctx: { client: { auth: { set: async () => { setCalled = true } } } },
    refreshToken: "same",
    currentTokenOf: () => "same",
    refresh: async () => ({ access: "acc", expiresAt: Date.now() + 900_000 }),
  })
  assert.equal(setCalled, false)
})

test("heartbeatBeat：连续两拍跟着轮换后的 token 走（模拟真实多拍）", async () => {
  // 这就是旧实现会掉号的地方：旧实现两拍都用 't0'
  let disk = "t0"
  const seen = []
  const refresh = async (token) => {
    seen.push(token)
    const next = `t${seen.length}`
    return { access: `acc-${next}`, expiresAt: Date.now() + 900_000, rotatedRefresh: next }
  }
  const currentTokenOf = () => disk

  for (let i = 0; i < 3; i += 1) {
    const r = await heartbeatBeat({ refreshToken: "t0", currentTokenOf, refresh })
    disk = r.next // 轮换后写盘，下一拍必须读到新值
  }
  assert.deepEqual(seen, ["t0", "t1", "t2"], "每拍推进到轮换后的 token，不能重用旧值")
})

test("heartbeatBeat：refresh 抛错时错误外抛，交给上层 onError 判是否停心跳", async () => {
  await assert.rejects(
    () =>
      heartbeatBeat({
        refreshToken: "t0",
        currentTokenOf: () => "t0",
        refresh: async () => {
          throw new Error("REFRESH_TOKEN_REVOKED")
        },
      }),
    /REFRESH_TOKEN_REVOKED/,
  )
})

function usedAccess(req) {
  const raw = req?.body?.access ?? ""
  // credentialOf 的形状：cookie:refresh_token=<token>
  return String(raw).replace(/^cookie:refresh_token=/, "")
}
