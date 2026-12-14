// tests/login-failure.test.mjs —— 「登录不了」回归：0.1.1 调用了 isCredentialDead 却没定义它
import test from "node:test"
import assert from "node:assert/strict"

import { _internal } from "../index.mjs"

test("isCredentialDead 已定义并出口（否则 callback 里抛 ReferenceError → type:failed）", () => {
  assert.equal(typeof _internal.isCredentialDead, "function")
})

test("只有 401 / REFRESH_TOKEN_REVOKED / invalid_grant 算凭据死亡", () => {
  const dead = _internal.isCredentialDead
  assert.equal(dead(Object.assign(new Error("unauthorized"), { status: 401 })), true)
  assert.equal(dead(new Error("refresh 失败 HTTP 401")), false, "仅消息里的 401 不算，必须带 status")
  assert.equal(dead(new Error("REFRESH_TOKEN_REVOKED")), true)
  assert.equal(dead(new Error("invalid_grant")), true)
  assert.equal(dead({ code: "REFRESH_TOKEN_REVOKED" }), true)
  assert.equal(dead({ body: { error: "invalid_grant" } }), true)
})

test("429 / 网络抖动 / CloudFront 403 保留缓存，不算凭据死亡", () => {
  const dead = _internal.isCredentialDead
  assert.equal(dead(Object.assign(new Error("rate limited"), { status: 429 })), false)
  assert.equal(dead(Object.assign(new Error("forbidden"), { status: 403 })), false)
  assert.equal(dead(new Error("fetch failed")), false)
  assert.equal(dead(null), false)
  assert.equal(dead(undefined), false)
})
