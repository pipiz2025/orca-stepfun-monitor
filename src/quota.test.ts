import { assert, test } from 'orca/testing'
import { formatCompactBigInt, formatPercent } from './format'
import {
  buildStatusBar,
  bucketPercentages,
  crossedSnapshotBoundary,
  decodePlanUsage,
  minRemainingPercent,
  primaryBucket
} from './quota'
import { DEFAULT_SETTINGS, type PlanUsageSnapshot } from './types'

const NOW = 1_800_000_000_000

function tokenPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    observed_at_ms: NOW - 1000,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: {
      state: 'known',
      family: 'token',
      name: 'Step Plan Token Plus',
      subscription: { id: '1001', expires_at_ms: NOW + 10 * 86_400_000 }
    },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [
        {
          type: 'subscription',
          total: '8000000000',
          remaining: '5991000000',
          used_percent: 25.1125,
          resets_at_ms: NOW + 10 * 86_400_000,
          expires_at_ms: NOW + 10 * 86_400_000
        },
        {
          type: 'topup',
          total: '2000000000',
          remaining: '1500000000',
          used_percent: 25,
          resets_at_ms: null,
          expires_at_ms: null
        }
      ]
    },
    ...overrides
  }
}

function codingPayload(): Record<string, unknown> {
  return {
    schema_version: 1,
    observed_at_ms: NOW,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: {
      state: 'known',
      family: 'coding',
      name: 'Step Coding Pro',
      subscription: { id: '1002', expires_at_ms: NOW + 5 * 86_400_000 }
    },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [
        { id: 'five_hour', limited: true, used_percent: 75, resets_at_ms: NOW + 30 * 60_000 },
        { id: 'weekly', limited: true, used_percent: 40, resets_at_ms: NOW + 2 * 86_400_000 }
      ],
      credit_buckets: []
    }
  }
}

test('解码 Token Plan 额度并精确计算百分比', () => {
  const snap = decodePlanUsage(tokenPayload(), NOW)
  assert.equal(snap.plan.family, 'token')
  assert.equal(snap.plan.name, 'Step Plan Token Plus')
  const b = primaryBucket(snap)
  assert.ok(b)
  assert.equal(b.type, 'subscription')
  assert.equal(formatCompactBigInt(b.total), '80亿')
  assert.equal(formatCompactBigInt(b.remaining), '59.91亿')
  const p = bucketPercentages(b)
  assert.equal(p.remaining, 74.89)
  assert.equal(minRemainingPercent(snap), 74.89)
})

test('Token Plan 底栏支持剩余百分比、剩余数值、已用百分比三种显示', () => {
  const snap = decodePlanUsage(tokenPayload(), NOW)
  const base = { snapshot: snap, loading: false, error: null, needsLogin: false, authAvailable: true, now: NOW }
  assert.equal(buildStatusBar({ ...base, settings: { ...DEFAULT_SETTINGS } }).text, 'Step 余74.9%')
  assert.equal(
    buildStatusBar({ ...base, settings: { ...DEFAULT_SETTINGS, statusBarMetric: 'remainingQuota' } }).text,
    'Step 剩59.91亿'
  )
  assert.equal(
    buildStatusBar({ ...base, settings: { ...DEFAULT_SETTINGS, statusBarMetric: 'usedPercent' } }).text,
    'Step 用25.1%'
  )
  const bar = buildStatusBar({ ...base, settings: DEFAULT_SETTINGS })
  assert.equal(bar.tone, 'neutral')
  assert.ok(bar.icon === 'gauge')
  assert.ok(bar.tooltip.length <= 256)
})

test('Coding Plan 校验双窗口并展示较低剩余比例', () => {
  const snap = decodePlanUsage(codingPayload(), NOW)
  const bar = buildStatusBar({
    snapshot: snap,
    loading: false,
    error: null,
    needsLogin: false,
    authAvailable: true,
    settings: { ...DEFAULT_SETTINGS, warnRemainingPercent: 30 },
    now: NOW
  })
  assert.equal(bar.text, 'Step 5h余25%·周余60%')
  assert.equal(bar.tone, 'warning')
  assert.equal(bar.icon, 'gauge')
  assert.equal(minRemainingPercent(snap), 25)
})

test('阈值与 401 凭证失效映射为对应底栏状态', () => {
  const snap = decodePlanUsage(tokenPayload({
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [
        { type: 'subscription', total: '1000', remaining: '50', used_percent: 95, resets_at_ms: null, expires_at_ms: null }
      ]
    }
  }), NOW)
  assert.equal(
    buildStatusBar({ snapshot: snap, loading: false, error: null, needsLogin: false, authAvailable: true, settings: DEFAULT_SETTINGS, now: NOW }).tone,
    'danger'
  )
  const expired = buildStatusBar({
    snapshot: null, loading: false, error: 'HTTP 401', needsLogin: true, authAvailable: true, settings: DEFAULT_SETTINGS, now: NOW
  })
  assert.equal(expired.text, 'Step 凭证失效')
  assert.equal(expired.tone, 'danger')
  const unconfigured = buildStatusBar({
    snapshot: null, loading: false, error: '未找到凭证', needsLogin: false, authAvailable: false, settings: DEFAULT_SETTINGS, now: NOW
  })
  assert.equal(unconfigured.text, 'Step 未登录')
  assert.equal(unconfigured.tone, 'warning')
})

test('严格拒绝畸形响应（负数、越界百分比、矛盾状态、未知字段类型）', () => {
  const bad = [
    { ...tokenPayload(), schema_version: 2 },
    { ...tokenPayload(), scope: 'org' },
    { ...tokenPayload(), account: { id: '0' } },
    tokenPayload({
      quota: {
        state: 'partial', allowed: true, reason: null, windows: [], credit_buckets: []
      }
    }),
    tokenPayload({
      quota: {
        state: 'known',
        allowed: true,
        reason: null,
        windows: [],
        credit_buckets: [
          { type: 'subscription', total: '-5', remaining: '3', used_percent: 0, resets_at_ms: null, expires_at_ms: null }
        ]
      }
    }),
    (() => {
      const c = codingPayload()
      const q = c.quota as Record<string, unknown>
      q.windows = [{ id: 'five_hour', limited: true, used_percent: 10, resets_at_ms: null }]
      return c
    })()
  ]
  for (const item of bad) {
    assert.throws(() => decodePlanUsage(item, NOW))
  }
})

test('未识别的额度桶类型降级为 unsupported 而不整体失败', () => {
  const snap = decodePlanUsage(tokenPayload({
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [
        { type: 'promo_bonus', total: '500', remaining: '100', used_percent: 80, resets_at_ms: null, expires_at_ms: null },
        { type: 'subscription', total: '1000', remaining: '900', used_percent: 10, resets_at_ms: null, expires_at_ms: null }
      ]
    }
  }), NOW)
  const buckets = snap.quota.credit_buckets ?? []
  assert.equal(buckets.length, 2)
  assert.equal(buckets[0].unsupported, true)
  assert.equal(primaryBucket(snap)?.type, 'subscription')
})

test('窗口重置或订阅到期跨过当前时间时触发提前刷新', () => {
  const raw = codingPayload()
  const resetAt = NOW - 5_000
  ;(raw.quota as Record<string, unknown>).windows = [
    { id: 'five_hour', limited: true, used_percent: 10, resets_at_ms: resetAt },
    { id: 'weekly', limited: false, used_percent: null, resets_at_ms: null }
  ]
  const snap = decodePlanUsage(raw, NOW)
  assert.equal(crossedSnapshotBoundary(snap, NOW - 60_000, NOW), true)
  assert.equal(crossedSnapshotBoundary(snap, NOW, NOW), false)
})

test('unavailable 套餐或 family=none 展示无套餐提示', () => {
  const snap = decodePlanUsage({
    schema_version: 1,
    observed_at_ms: NOW,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: { state: 'unavailable', family: 'none', name: null, subscription: null },
    quota: { state: 'known', allowed: false, reason: 'no_plan', windows: [], credit_buckets: [] }
  }, NOW)
  const bar = buildStatusBar({ snapshot: snap, loading: false, error: null, needsLogin: false, authAvailable: true, settings: DEFAULT_SETTINGS, now: NOW })
  assert.equal(bar.text, 'Step 无套餐')
  assert.equal(formatPercent(null), '—')
  assert.equal(formatCompactBigInt('123456789'), '1.23亿')
})

// Type reference to keep TS happy about unused type import if removed by bundler checks.
const _typeCheck: PlanUsageSnapshot | null = null
void _typeCheck
