import { assert, test } from 'orca/testing'
import { fetchPlanUsage, type FetchLike } from './api'

const ENDPOINT = 'https://api.stepfun.com/step_plan/v1/usage'
const TOKEN = 'super-secret-token-should-never-leak'

function validBody(): string {
  return JSON.stringify({
    schema_version: 1,
    observed_at_ms: 1_800_000_000_000,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: { state: 'known', family: 'token', name: 'Plus', subscription: null },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [{ type: 'subscription', total: '1000', remaining: '800', used_percent: 20, resets_at_ms: null, expires_at_ms: null }]
    }
  })
}

function jsonResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } })
}

test('成功响应携带 Bearer 头请求并严格解码，同时校验账号 uid 一致性', async () => {
  let seenAuth = ''
  const fetchImpl: FetchLike = async (_input, init) => {
    seenAuth = String((init?.headers as Record<string, string>).authorization)
    return jsonResponse(validBody())
  }
  const res = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, uid: '100000000000000001', fetchImpl, now: () => 1_800_000_000_100 })
  assert.equal(res.ok, true)
  assert.equal(seenAuth, `Bearer ${TOKEN}`)

  const mismatch = await fetchPlanUsage({
    endpoint: ENDPOINT, token: TOKEN, uid: '9999999', fetchImpl, now: () => 1_800_000_000_100
  })
  assert.equal(mismatch.ok, false)
  if (!mismatch.ok) assert.ok(mismatch.error.includes('不一致'))
})

test('401/403 标记 needsLogin 且任何错误文案都不泄漏 Token', async () => {
  for (const status of [401, 403]) {
    const fetchImpl: FetchLike = async () => jsonResponse(`{"error":"invalid ${TOKEN}"}`, status)
    const res = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, fetchImpl })
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.needsLogin, true)
      assert.equal(res.httpStatus, status)
      assert.ok(!res.error.includes(TOKEN), `error leaked token: ${res.error}`)
    }
  }
})

test('429 解析 Retry-After 秒数并返回冷却毫秒数', async () => {
  const fetchImpl: FetchLike = async () => jsonResponse('rate limited', 429, { 'retry-after': '120' })
  const res = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, fetchImpl })
  assert.equal(res.ok, false)
  if (!res.ok) {
    assert.equal(res.retryAfterMs, 120_000)
    assert.ok(res.error.includes('120'))
  }
})

test('服务端错误、非 JSON、超时都转换为可读错误且不抛未捕获异常', async () => {
  const fail500: FetchLike = async () => jsonResponse('internal', 500)
  const r500 = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, fetchImpl: fail500 })
  assert.equal(r500.ok, false)
  if (!r500.ok) assert.equal(r500.httpStatus, 500)

  const badJson: FetchLike = async () => jsonResponse('<html>bad gateway</html>')
  const rBad = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, fetchImpl: badJson })
  assert.equal(rBad.ok, false)
  if (!rBad.ok) assert.ok(rBad.error.includes('JSON'))

  const slow: FetchLike = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')))
    })
  const rTimeout = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, fetchImpl: slow, timeoutMs: 30 })
  assert.equal(rTimeout.ok, false)
  if (!rTimeout.ok) assert.ok(rTimeout.error.includes('超时'))

  const netErr: FetchLike = async () => { throw new Error('connect ECONNREFUSED') }
  const rNet = await fetchPlanUsage({ endpoint: ENDPOINT, token: TOKEN, fetchImpl: netErr })
  assert.equal(rNet.ok, false)
  if (!rNet.ok) assert.ok(rNet.error.includes('网络连接失败'))
})
