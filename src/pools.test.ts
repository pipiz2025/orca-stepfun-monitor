import { test, assert } from 'orca/testing'
import { decodeCreditGrantsPayload } from './collectors/credit-grants'
import { decodeModelPoolsPayload } from './collectors/model-pools'
import { buildStatusBar } from './quota'
import {
  applyLabelOverrides,
  crossedPoolsBoundary,
  formatPoolLabel,
  parsePoolLabelOverrides,
  poolStatusSegments,
  poolWindowLabel,
  summarizePools
} from './pools'
import type { ExtraPoolQuota, PlanUsageSnapshot, PluginSettings } from './types'
import { DEFAULT_SETTINGS } from './types'

const NOW = Date.now()

function tokenSnapshot(): PlanUsageSnapshot {
  return {
    schema_version: 1,
    observed_at_ms: NOW,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: {
      state: 'known',
      family: 'token',
      name: 'Token-Pro-季付',
      subscription: { id: '1001', expires_at_ms: NOW + 30 * 86_400_000 }
    },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [
        { type: 'subscription', total: '8000000000', remaining: '5991000000', used_percent: 25.1125, resets_at_ms: null, expires_at_ms: null }
      ]
    }
  }
}

function poolsPayload(extraKeys: string[] = []) {
  return {
    model_pool_rate_limits: [
      {
        pool_key: 'deepseek',
        models: ['deepseek-v4-pro', 'deepseek-v3.2'],
        limit: '800000000',
        used: '176856774',
        remaining: '623143226',
        left_rate: 0.778929,
        window: 'month',
        reset_time: String(Math.floor((NOW + 15 * 86_400_000) / 1000))
      },
      ...extraKeys.map((key, idx) => ({
        poolKey: key,
        models: [],
        limit: 1000,
        used: 100,
        remaining: 900,
        leftRate: 0.9,
        window: idx % 2 === 0 ? 'week' : '5h',
        resetTime: '0'
      }))
    ]
  }
}

function barInput(extraPools?: ExtraPoolQuota[], settings: Partial<PluginSettings> = {}) {
  return {
    snapshot: tokenSnapshot(),
    loading: false,
    error: null,
    needsLogin: false,
    authAvailable: true,
    settings: { ...DEFAULT_SETTINGS, ...settings },
    extraPools,
    now: NOW
  }
}

test('模型池标签格式化：品牌大小写、泛化未知池名、用户自定义覆盖、中文保留', () => {
  assert.equal(formatPoolLabel('deepseek'), 'DeepSeek')
  assert.equal(formatPoolLabel('kimi'), 'Kimi')
  assert.equal(formatPoolLabel('glm'), 'GLM')
  assert.equal(formatPoolLabel('my_new_pool-x'), 'My New Pool X')
  assert.equal(formatPoolLabel('未来池'), '未来池')
  assert.equal(formatPoolLabel('deepseek', { deepseek: 'DS' }), 'DS')

  const ok = parsePoolLabelOverrides('{"deepseek":"深度求索","qwen":"通义"}')
  assert.equal(ok.error, null)
  assert.equal(ok.overrides.deepseek, '深度求索')
  assert.equal(parsePoolLabelOverrides('not-json').error !== null, true)
  assert.equal(parsePoolLabelOverrides('[1,2]').error !== null, true)
  assert.equal(parsePoolLabelOverrides('').error, null)
})

test('窗口标签：已知窗口中文化，未知窗口原样保留，reset_time 秒级时间戳兼容', () => {
  assert.equal(poolWindowLabel('month'), '月度')
  assert.equal(poolWindowLabel('week'), '每周')
  assert.equal(poolWindowLabel('5h'), '5 小时')
  assert.equal(poolWindowLabel('quarterly'), 'quarterly')
  assert.equal(poolWindowLabel(null), '')

  const { pools, warnings } = decodeModelPoolsPayload(poolsPayload(['qwen', 'gemini_flash']), { gemini_flash: 'Gemini' })
  assert.equal(warnings.length, 0)
  assert.equal(pools.length, 3, '不按 pool_key 写死，未知池也完整保留')
  assert.equal(pools[0].poolKey, 'deepseek')
  assert.equal(pools[0].label, 'DeepSeek')
  assert.equal(pools[0].remaining, '623143226')
  assert.equal(pools[0].remaining_percent, 77.89)
  assert.equal(pools[0].used_percent, 22.1)
  assert.ok(pools[0].resets_at_ms && Math.abs(pools[0].resets_at_ms - (NOW + 15 * 86_400_000)) < 2000)
  assert.equal(pools[1].poolKey, 'qwen')
  assert.equal(pools[1].window, 'week')
  assert.equal(pools[1].resets_at_ms, null)
  assert.equal(pools[2].label, 'Gemini')
  assert.equal(pools[2].window, '5h')

  // camelCase variant
  const camel = decodeModelPoolsPayload({
    modelPoolRateLimits: [{ poolKey: 'doubao', limit: '100', remaining: '50', leftRate: 0.5 }]
  })
  assert.equal(camel.pools.length, 1)
  assert.equal(camel.pools[0].used, '50')
  assert.equal(camel.pools[0].remaining_percent, 50)
})

test('模型池解析：空数组合法；缺列表/异常字段报错或告警，不伪造数据', () => {
  assert.deepEqual(decodeModelPoolsPayload({ model_pool_rate_limits: [] }).pools, [])
  let threw = false
  try {
    decodeModelPoolsPayload({ model_pool_rate_limits: 'bad' })
  } catch {
    threw = true
  }
  assert.equal(threw, true)

  const partial = decodeModelPoolsPayload({
    model_pool_rate_limits: [
      { pool_key: 'valid', limit: '10', remaining: '8' },
      { limit: '10' },
      'not-an-object'
    ]
  })
  assert.equal(partial.pools.length, 1)
  assert.equal(partial.warnings.length, 2)
})

test('赠送额度只在面板展示，不进入模型池底栏、tooltip 或数量截断', () => {
  const { pools: gifts } = decodeCreditGrantsPayload({
    grants: [{ series_code: 'new-year', name: '元旦惊喜', credit_total: '100', credit_used: '99', credit_residual: '1' }]
  })
  const { pools: models } = decodeModelPoolsPayload(poolsPayload())
  const bar = buildStatusBar(barInput([...gifts, ...models]))
  assert.equal(bar.text, 'Step 余74.9%·DeepSeek余77.9%')
  assert.equal(bar.tone, 'neutral', '赠送额度低余量不改变模型池底栏着色')
  assert.equal(bar.tooltip.includes('元旦惊喜'), false)
  assert.equal(buildStatusBar(barInput(gifts)).text, 'Step 余74.9%')
  assert.deepEqual(
    poolStatusSegments([...gifts, ...models], { ...DEFAULT_SETTINGS, maxPoolsInStatusBar: 1 }),
    ['DeepSeek余77.9%'],
    '赠送额度不计入模型池底栏数量截断'
  )
  assert.equal(crossedPoolsBoundary([{ ...gifts[0], expires_at_ms: NOW - 1000 }], NOW - 5000, NOW), true)
  assert.equal(crossedPoolsBoundary(gifts, NOW, NOW), false)
})

test('底栏文案拼接：Token 与 Coding 套餐、开关、数量截断、阈值变色、256 字 tooltip 约束', () => {
  const { pools } = decodeModelPoolsPayload(poolsPayload())
  const main = barInput().settings
  assert.equal(buildStatusBar(barInput(undefined)).text, 'Step 余74.9%')
  assert.equal(buildStatusBar(barInput(pools)).text, 'Step 余74.9%·DeepSeek余77.9%')
  assert.equal(buildStatusBar(barInput(pools, { statusBarMetric: 'usedPercent' })).text, 'Step 用25.1%·DeepSeek用22.1%')
  assert.equal(buildStatusBar(barInput(pools, { showPoolsInStatusBar: false })).text, 'Step 余74.9%')

  const bar = buildStatusBar(barInput(pools))
  assert.equal(bar.tone, 'neutral')
  assert.ok(bar.tooltip.includes('DeepSeek'), 'tooltip 包含 DeepSeek 明细')
  assert.ok(bar.tooltip.length <= 256, `tooltip 长度 ${bar.tooltip.length} <= 256`)

  const lowPools: ExtraPoolQuota[] = [{ ...pools[0], remaining_percent: 15 }]
  assert.equal(buildStatusBar(barInput(lowPools)).tone, 'warning')
  const criticalPools: ExtraPoolQuota[] = [{ ...pools[0], remaining_percent: 5 }]
  assert.equal(buildStatusBar(barInput(criticalPools)).tone, 'danger')
  // Low hidden pool (truncated by maxPoolsInStatusBar=1) should not color the bar red unexpectedly.
  const hiddenLow = buildStatusBar(barInput([...pools, ...criticalPools], { maxPoolsInStatusBar: 1 }))
  assert.equal(hiddenLow.text, 'Step 余74.9%·DeepSeek余77.9%·+1')
  assert.equal(hiddenLow.tone, 'neutral')

  // Coding family also carries model pool segments
  const codingSnap: PlanUsageSnapshot = {
    ...tokenSnapshot(),
    plan: { state: 'known', family: 'coding', name: 'Coding', subscription: null },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [
        { id: 'five_hour', limited: true, used_percent: 75, resets_at_ms: null },
        { id: 'weekly', limited: true, used_percent: 40, resets_at_ms: null }
      ],
      credit_buckets: []
    }
  }
  const codingBar = buildStatusBar({ ...barInput(pools), snapshot: codingSnap })
  assert.equal(codingBar.text, 'Step 5h余25%·周余60%·DeepSeek余77.9%')
  assert.ok(main.showPoolsInStatusBar)

  const renamed = applyLabelOverrides(pools, { deepseek: 'DS' })
  assert.equal(renamed[0].label, 'DS')
  assert.ok(summarizePools(pools).includes('DeepSeek'))
  assert.equal(crossedPoolsBoundary([{ ...pools[0], resets_at_ms: NOW - 1000 }], NOW - 5000, NOW), true)
  assert.equal(crossedPoolsBoundary([{ ...pools[0], resets_at_ms: NOW - 1000 }], NOW, NOW), false)
})
