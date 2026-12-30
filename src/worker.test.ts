import { mockHost, mountWorker, test, assert } from 'orca/testing'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as workerModule from './worker'

type Step = typeof globalThis extends { fetch: infer F } ? F : never

const NOW = Date.now()

function tokenBody(remaining = '7000000000', total = '8000000000'): string {
  return JSON.stringify({
    schema_version: 1,
    observed_at_ms: Date.now() - 500,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: {
      state: 'known',
      family: 'token',
      name: 'Step Plan Token Plus',
      subscription: { id: '1001', expires_at_ms: NOW + 20 * 86_400_000 }
    },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [
        { type: 'subscription', total, remaining, used_percent: 12.5, resets_at_ms: null, expires_at_ms: NOW + 20 * 86_400_000 }
      ]
    }
  })
}

function withFetch(handler: (input: string, init?: RequestInit) => Promise<Response>, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch
  globalThis.fetch = handler as unknown as Step
  return fn().finally(() => {
    globalThis.fetch = original
  })
}

test('worker 启动自动读取凭证、刷新额度、发布底栏 statusBar.update 并广播面板事件', async () => {
  let calls = 0
  await withFetch(
    async (_input, init) => {
      calls += 1
      assert.equal(String((init?.headers as Record<string, string>).authorization), 'Bearer test-step-token-123')
      return new Response(tokenBody(), { status: 200 })
    },
    async () => {
      const host = mockHost({ secrets: { manualToken: 'test-step-token-123' } })
      const worker = await mountWorker(workerModule, { host })
      try {
        // Initial refresh kicked off asynchronously; wait briefly for it to settle.
        for (let i = 0; i < 40 && !host.callsOf('statusBar.update').some((c) => {
          const p = (c as { params?: { text?: string } }).params ?? (c as Record<string, unknown>)
          return typeof (p as { text?: unknown }).text === 'string' && (p as { text: string }).text.includes('Step 余')
        }); i++) {
          await new Promise((r) => setTimeout(r, 25))
        }
        const updates = host.callsOf('statusBar.update')
        assert.ok(updates.length >= 1, 'should call statusBar.update')
        const view = await worker.request('status.get')
        assert.equal(view.state, 'ready')
        assert.equal(view.statusBarText, 'Step 余87.5%')
        assert.equal(view.auth.source, 'manual')
        assert.equal(view.needsLogin, false)
        assert.ok(worker.posts.some((p) => p.event === 'status.changed'))
        assert.ok(calls >= 1)
      } finally {
        await worker.deactivate()
      }
    }
  )
})

test('token.set 校验并加密保存 Token，token.clear 恢复环境凭证或提示未登录', async () => {
  await withFetch(
    async () => new Response(tokenBody('4000000000'), { status: 200 }),
    async () => {
      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        // Short token rejected
        let rejected = false
        try {
          await worker.request('token.set', { token: 'ab' })
        } catch {
          rejected = true
        }
        assert.equal(rejected, true)

        const saved = await worker.request('token.set', { token: 'manual-plan-token-abcdef' })
        assert.equal(saved.auth.source, 'manual')
        assert.equal(saved.statusBarText, 'Step 余50%')
        assert.equal((await host.data()).secrets.manualToken, 'manual-plan-token-abcdef')

        const cleared = await worker.request('token.clear')
        assert.equal((await host.data()).secrets.manualToken, undefined)
        assert.equal(cleared.snapshot, null)
      } finally {
        await worker.deactivate()
      }
    }
  )
})

test('401 失效标记 needsLogin 并清理缓存快照；429 进入冷却期拦截非强制刷新', async () => {
  let mode: 'ok' | '401' | '429' = 'ok'
  let networkCalls = 0
  await withFetch(
    async () => {
      networkCalls += 1
      if (mode === '401') return new Response('unauthorized', { status: 401 })
      if (mode === '429') return new Response('too many', { status: 429, headers: { 'retry-after': '120' } })
      return new Response(tokenBody(), { status: 200 })
    },
    async () => {
      const host = mockHost({ secrets: { manualToken: 'test-step-token-123' } })
      const worker = await mountWorker(workerModule, { host })
      try {
        await new Promise((r) => setTimeout(r, 100))
        mode = '429'
        const throttled = await worker.request('quota.refresh', { force: true })
        assert.ok(throttled.error && throttled.error.includes('429'))
        assert.ok(throttled.nextRefreshAt && throttled.nextRefreshAt > Date.now() + 100_000)
        const countAfter429 = networkCalls
        await worker.request('quota.refresh', { force: false })
        assert.equal(networkCalls, countAfter429, 'cooldown blocks non-forced refresh')

        mode = '401'
        const unauthorized = await worker.request('quota.refresh', { force: true })
        assert.equal(unauthorized.needsLogin, true)
        assert.equal(unauthorized.snapshot, null)
        assert.equal(unauthorized.statusBarText, 'Step 凭证失效')
      } finally {
        await worker.deactivate()
      }
    }
  )
})

test('settings.update 持久化底栏显示与阈值配置，拒绝非法枚举值', async () => {
  await withFetch(
    async () => new Response(tokenBody(), { status: 200 }),
    async () => {
      const host = mockHost({ secrets: { manualToken: 'test-step-token-123' } })
      const worker = await mountWorker(workerModule, { host })
      try {
        await new Promise((r) => setTimeout(r, 100))
        const updated = await worker.request('settings.update', { key: 'statusBarMetric', value: 'remainingQuota' })
        assert.equal(updated.settings.statusBarMetric, 'remainingQuota')
        assert.equal(updated.statusBarText, 'Step 剩70亿')
        assert.equal((await host.data()).settings.statusBarMetric, 'remainingQuota')

        let rejected = false
        try {
          await worker.request('settings.update', { key: 'statusBarMetric', value: 'invalid-metric' })
        } catch {
          rejected = true
        }
        assert.equal(rejected, true)

        const summary = await worker.command('stepfun.status')
        assert.ok(typeof summary === 'string' && (summary as string).includes('Step Plan Token Plus'))
      } finally {
        await worker.deactivate()
      }
    }
  )
})

function poolsBody() {
  return JSON.stringify({
    model_pool_rate_limits: [
      {
        pool_key: 'deepseek',
        models: ['deepseek-v4-pro'],
        limit: '800000000',
        used: '176856774',
        remaining: '623143226',
        left_rate: 0.7789,
        window: 'month',
        reset_time: String(Math.floor((Date.now() + 10 * 86_400_000) / 1000))
      }
    ]
  })
}

function grantsBody() {
  return JSON.stringify({
    status: 1,
    desc: 'ok',
    total: { credit_total: '200000000', credit_used: '1234567', credit_residual: '198765433' },
    grants: [{
      series_code: 'test-new-year', name: '元旦惊喜', status: 2,
      credit_total: '200000000', credit_used: '1234567', credit_residual: '198765433',
      expire_at: '1893456000', usable_now: true, next_usable_at: '0',
      usage_rule_desc: '工作日 00:00-23:59、周末 00:00-23:59 可用'
    }]
  })
}

async function withTempSessionFile(fn: (filePath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sf-worker-pool-'))
  const filePath = join(dir, 'step-login.json')
  writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      profile: 'step_plan',
      appId: '10300',
      deviceId: 'dev-1',
      accessToken: 'web-at-valid',
      refreshToken: 'web-rt-valid',
      accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      refreshExpiresAt: Math.floor(Date.now() / 1000) + 86400
    })
  )
  try {
    await fn(filePath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('模型池联动：从 step-login.json 自动查询 DeepSeek 池，底栏拼接且支持开关/简称覆盖/失败隔离', async () => {
  await withTempSessionFile(async (sessionFilePath) => {
    let poolFails = false
    await withFetch(
      async (input) => {
        if (input.includes('ListMyCreditGrants')) return new Response(grantsBody(), { status: 200 })
        if (input.includes('QueryStepPlanRateLimit')) {
          if (poolFails) return new Response('boom', { status: 500 })
          return new Response(poolsBody(), { status: 200 })
        }
        return new Response(tokenBody(), { status: 200 })
      },
      async () => {
        const host = mockHost({
          secrets: { manualToken: 'test-step-token-123' },
          settings: { sessionFilePath }
        })
        const worker = await mountWorker(workerModule, { host })
        try {
          const first = await worker.request('quota.refresh', { force: true })
          assert.equal(first.state, 'ready')
          assert.ok(first.extra, 'StatusView 包含 extra 模型池视图')
          assert.equal(first.extra?.pools.length, 2)
          assert.equal(first.extra?.pools.find((p) => p.kind === 'gift')?.label, '元旦惊喜')
          assert.equal(first.extra?.pools.find((p) => p.kind === 'gift')?.remaining, '198765433')
          assert.equal(first.extra?.pools[0].poolKey, 'deepseek')
          assert.equal(first.extra?.pools[0].label, 'DeepSeek')
          assert.equal(first.statusBarText, 'Step 余87.5%·DeepSeek余77.9%')

          // Pool endpoint fails -> main quota stays fresh, bar shows no bogus pool value.
          poolFails = true
          const failedPool = await worker.request('quota.refresh', { force: true })
          assert.equal(failedPool.state, 'ready')
          assert.equal(failedPool.snapshot?.quota.state, 'known')
          assert.ok(failedPool.extra?.error, '模型池错误以非阻断方式暴露给面板')
          assert.equal(failedPool.extra?.status, 'ready', '赠送额度仍成功时整体视图保持 ready')
          assert.equal(failedPool.extra?.pools.length, 1, '失败的模型池不显示过期数据')
          assert.equal(failedPool.extra?.pools[0].kind, 'gift')
          assert.equal(failedPool.statusBarText, 'Step 余87.5%', '底栏不展示已过期的池数据')
          poolFails = false
          await worker.request('quota.refresh', { force: true })

          // User label override and toggle take effect without breaking other settings.
          const renamed = await worker.request('settings.update', { key: 'poolLabelsJson', value: '{"deepseek":"DS"}' })
          assert.equal(renamed.statusBarText, 'Step 余87.5%·DS余77.9%')
          const toggled = await worker.request('settings.update', { key: 'showPoolsInStatusBar', value: false })
          assert.equal(toggled.statusBarText, 'Step 余87.5%')

          // Pool HTTP 401/500 doesn't mark main plan needsLogin.
          let badLabelRejected = false
          try {
            await worker.request('settings.update', { key: 'poolLabelsJson', value: '{bad json' })
          } catch {
            badLabelRejected = true
          }
          assert.equal(badLabelRejected, true)
        } finally {
          await worker.deactivate()
        }
      }
    )
  })
})

test('模型池联动：主套餐接口失败不影响已成功拉取的模型池', async () => {
  await withTempSessionFile(async (sessionFilePath) => {
    await withFetch(
      async (input) => {
        if (input.includes('ListMyCreditGrants')) return new Response(grantsBody(), { status: 200 })
        if (input.includes('QueryStepPlanRateLimit')) {
          return new Response(poolsBody(), { status: 200 })
        }
        return new Response('server error', { status: 502 })
      },
      async () => {
        const host = mockHost({
          secrets: { manualToken: 'test-step-token-123' },
          settings: { sessionFilePath }
        })
        const worker = await mountWorker(workerModule, { host })
        try {
          const view = await worker.request('quota.refresh', { force: true })
          assert.equal(view.snapshot, null, '主额度失败不伪造主额度快照')
          assert.ok(view.error, '主额度错误正常暴露')
          assert.equal(view.extra?.pools.length, 2, '模型池和赠送额度数据仍然拉取成功并展示')
          assert.ok(view.extra?.pools.some((p) => p.kind === 'gift'))
          assert.equal(view.extra?.status, 'ready')
        } finally {
          await worker.deactivate()
        }
      }
    )
  })
})
