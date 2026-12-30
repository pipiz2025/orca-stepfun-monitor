import { formatClock, formatCompactBigInt, formatCountdown, formatPercent } from './format'
import { combineTones, modelPoolsForStatusBar, poolRiskTone, poolStatusSegments, poolTooltipLine, visiblePoolsForStatusBar } from './pools'
import type {
  CreditBucket,
  ExtraPoolQuota,
  PlanFamily,
  PluginSettings,
  QuotaWindow,
  StatusBarModel,
  StatusBarMetric,
  PlanUsageSnapshot
} from './types'

const MAX_INT64 = 9223372036854775807n
const MAX_TIME_MS = 8_640_000_000_000_000
const MAX_SKEW_MS = 120_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(detail: string): never {
  throw new Error(`额度数据格式错误：${detail}`)
}

function cleanText(value: unknown, label: string, maxLen: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) fail(`${label} 无效`)
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 256) || 'unknown'
}

function decimal(value: unknown, label: string, nonZero = false): string {
  if (typeof value !== 'string' || !/^\d{1,19}$/.test(value)) fail(`${label} 不是有效数字`)
  const n = BigInt(value)
  if (n > MAX_INT64) fail(`${label} 超出范围`)
  if (nonZero && n <= 0n) fail(`${label} 必须大于 0`)
  return value
}

function time3(value: unknown, label: string): number | null {
  if (value === null) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIME_MS) return value
  return fail(`${label} 不是有效时间戳`)
}

function percentOrNull(value: unknown, label: string): number | null {
  if (value === null) return null
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) return value
  return fail(`${label} 超出 0–100 范围`)
}

export function decodePlanUsage(raw: unknown, now = Date.now()): PlanUsageSnapshot {
  if (!isRecord(raw)) fail('响应不是对象')
  if (raw.schema_version !== 1) fail('schema_version 不受支持')
  if (raw.scope !== 'personal_account') fail('scope 不是 personal_account')
  const observedAt = raw.observed_at_ms
  if (typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now + MAX_SKEW_MS) {
    fail('observed_at_ms 无效')
  }
  if (!isRecord(raw.account)) fail('缺少 account')
  const accountId = decimal(raw.account.id, 'account.id', true)

  if (!isRecord(raw.plan)) fail('缺少 plan')
  const planState = raw.plan.state
  if (planState !== 'known' && planState !== 'unavailable') fail('plan.state 无效')
  const family = raw.plan.family
  if (family !== 'coding' && family !== 'token' && family !== 'none') fail('plan.family 无效')
  const planName =
    raw.plan.name === null ? null : cleanText(raw.plan.name, 'plan.name', 1024)
  let subscription: { id: string; expires_at_ms: number | null } | null = null
  if (raw.plan.subscription !== null) {
    if (!isRecord(raw.plan.subscription)) fail('subscription 无效')
    subscription = {
      id: decimal(raw.plan.subscription.id, 'subscription.id', true),
      expires_at_ms: time3(raw.plan.subscription.expires_at_ms, 'subscription.expires_at_ms')
    }
  }
  if (planState === 'unavailable' && (planName !== null || subscription !== null)) fail('plan.state 与订阅信息矛盾')

  if (!isRecord(raw.quota)) fail('缺少 quota')
  const quotaState = raw.quota.state
  if (quotaState !== 'known' && quotaState !== 'partial') fail('quota.state 无效')
  if (typeof raw.quota.allowed !== 'boolean') fail('quota.allowed 无效')
  const allowed = raw.quota.allowed
  const reason = raw.quota.reason === null ? null : cleanText(raw.quota.reason, 'quota.reason', 1024)

  if (!Array.isArray(raw.quota.windows)) fail('quota.windows 不是数组')
  const windows: QuotaWindow[] = raw.quota.windows.map((item, index) => {
    if (!isRecord(item)) fail(`windows[${index}] 无效`)
    const id = item.id
    if (id !== 'five_hour' && id !== 'weekly') fail(`windows[${index}].id 无效`)
    if (typeof item.limited !== 'boolean') fail(`windows[${index}].limited 无效`)
    const usedPercent = percentOrNull(item.used_percent, `windows[${index}].used_percent`)
    if (item.limited !== (usedPercent !== null)) fail(`windows[${index}] limited 与 used_percent 矛盾`)
    return {
      id,
      limited: item.limited,
      used_percent: usedPercent,
      resets_at_ms: time3(item.resets_at_ms, `windows[${index}].resets_at_ms`)
    }
  })
  if (family === 'coding') {
    if (windows.length !== 2 || new Set(windows.map((w) => w.id)).size !== 2) fail('Coding 套餐必须包含 five_hour 与 weekly 窗口')
  } else if (windows.length !== 0) {
    fail('非 Coding 套餐不应包含窗口额度')
  }

  let buckets: CreditBucket[] | null = null
  if (raw.quota.credit_buckets !== null) {
    if (!Array.isArray(raw.quota.credit_buckets) || raw.quota.credit_buckets.length > 256) {
      fail('credit_buckets 无效')
    }
    buckets = raw.quota.credit_buckets.map((item, index) => {
      if (!isRecord(item)) fail(`credit_buckets[${index}] 无效`)
      const type = cleanText(item.type, `credit_buckets[${index}].type`, 128)
      if (type !== 'subscription' && type !== 'topup') {
        return {
          type,
          unsupported: true,
          total: '0',
          remaining: '0',
          used_percent: null,
          resets_at_ms: null,
          expires_at_ms: null
        }
      }
      return {
        type,
        total: decimal(item.total, `credit_buckets[${index}].total`),
        remaining: decimal(item.remaining, `credit_buckets[${index}].remaining`),
        used_percent: percentOrNull(item.used_percent, `credit_buckets[${index}].used_percent`),
        resets_at_ms: time3(item.resets_at_ms, `credit_buckets[${index}].resets_at_ms`),
        expires_at_ms: time3(item.expires_at_ms, `credit_buckets[${index}].expires_at_ms`)
      }
    })
  }
  if (quotaState === 'partial' && family !== 'token') fail('非 Token Plan 的 quota.state 不能为 partial')
  if (quotaState === 'partial' && buckets !== null) fail('quota.state=partial 时 credit_buckets 必须为 null')
  if (quotaState === 'known' && buckets === null) fail('quota.state=known 时 credit_buckets 不能为 null')
  if (family !== 'token' && buckets !== null && buckets.length > 0) fail('非 Token 套餐不应包含 credit_buckets')
  if (family === 'none' && (subscription !== null || allowed)) fail('plan.family=none 时状态矛盾')

  return {
    schema_version: 1,
    observed_at_ms: observedAt,
    scope: 'personal_account',
    account: { id: accountId },
    plan: { state: planState, family, name: planName, subscription },
    quota: { state: quotaState, allowed, reason, windows, credit_buckets: buckets }
  }
}

export function crossedSnapshotBoundary(snapshot: PlanUsageSnapshot, receivedAt: number, now = Date.now()): boolean {
  const passed = (value: number | null | undefined): boolean =>
    value != null && value <= now && receivedAt < value
  if (passed(snapshot.plan.subscription?.expires_at_ms)) return true
  for (const w of snapshot.quota.windows) {
    if (passed(w.resets_at_ms)) return true
  }
  for (const b of snapshot.quota.credit_buckets ?? []) {
    if (passed(b.resets_at_ms) || passed(b.expires_at_ms)) return true
  }
  return false
}

export function bucketPercentages(bucket: CreditBucket): { used: number | null; remaining: number | null } {
  if (bucket.unsupported) return { used: null, remaining: null }
  try {
    const total = BigInt(bucket.total)
    const rem = BigInt(bucket.remaining)
    if (total <= 0n) {
      if (bucket.used_percent == null) return { used: null, remaining: null }
      const used = Math.min(100, Math.max(0, Math.round(bucket.used_percent * 10) / 10))
      return { used, remaining: Math.round((100 - used) * 10) / 10 }
    }
    const remBp = (rem * 10_000n + total / 2n) / total
    const remaining = Math.min(100, Math.max(0, Number(remBp) / 100))
    const used = Math.round((100 - remaining) * 10) / 10
    return { used, remaining }
  } catch {
    return { used: bucket.used_percent, remaining: bucket.used_percent == null ? null : 100 - bucket.used_percent }
  }
}

export function windowPercentages(window: QuotaWindow): { used: number | null; remaining: number | null } {
  if (!window.limited || window.used_percent == null) return { used: null, remaining: null }
  const used = Math.round(window.used_percent * 10) / 10
  return { used, remaining: Math.round((100 - used) * 10) / 10 }
}

export function bucketLabel(bucket: CreditBucket): string {
  if (bucket.unsupported) return `其他额度（${bucket.type}）`
  if (bucket.type === 'subscription') return '套餐额度'
  if (bucket.type === 'topup') return '加油包额度'
  return bucket.type
}

export function windowLabel(id: 'five_hour' | 'weekly'): string {
  return id === 'five_hour' ? '5 小时窗口' : '每周窗口'
}

export function primaryBucket(snapshot: PlanUsageSnapshot): CreditBucket | null {
  const buckets = (snapshot.quota.credit_buckets ?? []).filter((b) => !b.unsupported)
  return (
    buckets.find((b) => b.type === 'subscription') ??
    buckets.find((b) => BigInt(b.remaining) > 0n) ??
    buckets[0] ??
    null
  )
}

export function minRemainingPercent(snapshot: PlanUsageSnapshot): number | null {
  if (snapshot.plan.family === 'token') {
    const b = primaryBucket(snapshot)
    return b ? bucketPercentages(b).remaining : null
  }
  if (snapshot.plan.family === 'coding') {
    const rem = snapshot.quota.windows
      .map((w) => windowPercentages(w).remaining)
      .filter((v): v is number => v != null)
    return rem.length ? Math.min(...rem) : null
  }
  return null
}

function riskTone(
  remaining: number | null,
  allowed: boolean,
  settings: Pick<PluginSettings, 'warnRemainingPercent' | 'dangerRemainingPercent'>
): StatusBarModel['tone'] {
  if (!allowed) return 'danger'
  if (remaining == null) return 'neutral'
  if (remaining <= settings.dangerRemainingPercent) return 'danger'
  if (remaining <= settings.warnRemainingPercent) return 'warning'
  return 'neutral'
}

function windowShortLabel(id: 'five_hour' | 'weekly'): string {
  return id === 'five_hour' ? '5h' : '周'
}

export function buildStatusBar(input: {
  snapshot: PlanUsageSnapshot | null
  loading: boolean
  error: string | null
  needsLogin: boolean
  authAvailable: boolean
  settings: PluginSettings
  extraPools?: ExtraPoolQuota[]
  now?: number
}): StatusBarModel {
  const { snapshot, loading, error, needsLogin, authAvailable, settings } = input
  const now = input.now ?? Date.now()
  const extraPools = modelPoolsForStatusBar(input.extraPools ?? [])
  const poolToneOf = (): StatusBarModel['tone'] =>
    visiblePoolsForStatusBar(extraPools, settings).reduce<StatusBarModel['tone']>(
      (acc, p) => combineTones(acc, poolRiskTone(p, settings)),
      'neutral'
    )

  if (snapshot) {
    const staleSuffix = error || loading ? (needsLogin ? '' : ' 缓存') : ''
    if (snapshot.plan.state === 'unavailable' || snapshot.plan.family === 'none') {
      return {
        text: needsLogin ? 'Step 凭证失效' : 'Step 无套餐',
        icon: 'gauge',
        tone: needsLogin ? 'warning' : 'neutral',
        tooltip: makeTooltip([
          'StepFun Plan',
          needsLogin ? error : '当前账号暂无可用 Plan 订阅',
          `更新于 ${formatClock(snapshot.observed_at_ms)}`,
          '点击查看详情'
        ])
      }
    }

    if (snapshot.plan.family === 'token') {
      const bucket = primaryBucket(snapshot)
      const parts: string[] = [`StepFun Plan · ${snapshot.plan.name ?? 'Token 套餐'}`]
      if (needsLogin && error) {
        return {
          text: 'Step 凭证失效',
          icon: 'gauge',
          tone: 'danger',
          tooltip: makeTooltip([...parts, error, '点击重新登录或检查 Token'])
        }
      }
      if (bucket) {
        const { used, remaining } = bucketPercentages(bucket)
        const metric: StatusBarMetric = settings.statusBarMetric
        let baseText: string
        if (metric === 'remainingQuota') {
          baseText = `Step 剩${formatCompactBigInt(bucket.remaining)}`
        } else if (metric === 'usedPercent') {
          baseText = `Step 用${used != null ? `${Math.round(used * 10) / 10}%` : '--'}`
        } else {
          baseText = `Step 余${remaining != null ? `${Math.round(remaining * 10) / 10}%` : '--'}`
        }
        const poolSegs = poolStatusSegments(extraPools, settings)
        const text = [baseText, ...poolSegs].join('·') + staleSuffix
        const sub = snapshot.plan.subscription
        parts.push(
          `${bucketLabel(bucket)} 剩 ${formatCompactBigInt(bucket.remaining)} / 共 ${formatCompactBigInt(bucket.total)}（余 ${formatPercent(remaining)}）`
        )
        for (const p of extraPools) parts.push(poolTooltipLine(p, now))
        const topup = (snapshot.quota.credit_buckets ?? []).find((b) => !b.unsupported && b.type === 'topup')
        if (topup && BigInt(topup.total) > 0n && !poolSegs.length) {
          const tp = bucketPercentages(topup)
          parts.push(`加油包剩 ${formatCompactBigInt(topup.remaining)}（余 ${formatPercent(tp.remaining)}）`)
        }
        if (sub?.expires_at_ms && !poolSegs.length) parts.push(`套餐到期 ${formatClock(sub.expires_at_ms)}`)
        if (!snapshot.quota.allowed && snapshot.quota.reason) parts.push(`受限：${snapshot.quota.reason}`)
        parts.push(`更新 ${formatClock(snapshot.observed_at_ms)}`)
        if (error) parts.push(`刷新失败：${error.slice(0, 50)}`)
        parts.push('点击详情')
        return {
          text,
          icon: 'gauge',
          tone: combineTones(riskTone(remaining, snapshot.quota.allowed, settings), poolToneOf()),
          tooltip: makeTooltip(parts)
        }
      }
      return {
        text: `Step 同步中${error ? ' 异常' : ''}`,
        icon: 'gauge',
        tone: 'neutral',
        tooltip: makeTooltip([...parts, snapshot.quota.state === 'partial' ? '额度桶统计中' : '暂无额度桶数据', error])
      }
    }

    // coding family
    if (needsLogin && error) {
      return {
        text: 'Step 凭证失效',
        icon: 'gauge',
        tone: 'danger',
        tooltip: makeTooltip([`StepFun Plan · ${snapshot.plan.name ?? 'Coding 套餐'}`, error, '点击检查 Token'])
      }
    }
    const five = snapshot.quota.windows.find((w) => w.id === 'five_hour')
    const weekly = snapshot.quota.windows.find((w) => w.id === 'weekly')
    const segments: string[] = []
    for (const w of [five, weekly]) {
      if (!w) continue
      const p = windowPercentages(w)
      const label = windowShortLabel(w.id)
      if (p.remaining == null) segments.push(`${label}不限`)
      else if (settings.statusBarMetric === 'usedPercent') segments.push(`${label}用${Math.round((p.used ?? 0) * 10) / 10}%`)
      else segments.push(`${label}余${Math.round(p.remaining * 10) / 10}%`)
    }
    const minRem = minRemainingPercent(snapshot)
    const poolSegs = poolStatusSegments(extraPools, settings)
    return {
      text: `Step ${[...segments, ...poolSegs].join('·') || '--'}${staleSuffix}`,
      icon: 'gauge',
      tone: combineTones(riskTone(minRem, snapshot.quota.allowed, settings), poolToneOf()),
      tooltip: makeTooltip([
        `StepFun Plan · ${snapshot.plan.name ?? 'Coding 套餐'}`,
        ...[five, weekly].filter((w): w is QuotaWindow => Boolean(w)).map((w) => {
          const p = windowPercentages(w)
          return `${windowLabel(w.id)}${p.used == null ? '不限量' : `已用 ${formatPercent(p.used)}`} · 重置 ${formatCountdown(w.resets_at_ms, now)}`
        }),
        ...extraPools.map((p) => poolTooltipLine(p, now)),
        snapshot.plan.subscription?.expires_at_ms && !poolSegs.length ? `到期 ${formatClock(snapshot.plan.subscription.expires_at_ms)}` : '',
        `更新 ${formatClock(snapshot.observed_at_ms)}`,
        error ? `刷新失败：${error.slice(0, 50)}` : '',
        '点击详情'
      ])
    }
  }

  if (needsLogin) {
    return {
      text: 'Step 凭证失效',
      icon: 'gauge',
      tone: 'danger',
      tooltip: makeTooltip(['StepFun Plan', error ?? 'StepCode 登录凭证已失效', '点击查看详情'])
    }
  }
  if (!authAvailable) {
    return {
      text: 'Step 未登录',
      icon: 'gauge',
      tone: 'warning',
      tooltip: makeTooltip(['StepFun Plan 未检测到可用凭证', error ?? '请先在 StepCode 中执行 step login，或在面板粘贴 Token'])
    }
  }
  if (loading || snapshot == null) {
    if (error) {
      return {
        text: 'Step 查询失败',
        icon: 'gauge',
        tone: 'warning',
        tooltip: makeTooltip(['StepFun Plan', error, '点击查看详情或重试'])
      }
    }
    return {
      text: 'Step 加载中…',
      icon: 'gauge',
      tone: 'neutral',
      tooltip: '正在查询 StepFun Plan 套餐额度'
    }
  }
  return { text: 'Step --', icon: 'gauge', tone: 'neutral', tooltip: 'StepFun Plan 套餐额度' }
}

function makeTooltip(parts: Array<string | null | undefined>): string {
  const joined = parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' · ')
  return joined.length <= 256 ? joined : `${joined.slice(0, 253)}…`
}

export function summarizeSnapshot(snapshot: PlanUsageSnapshot, now = Date.now()): string {
  const name = snapshot.plan.name ?? (snapshot.plan.family === 'token' ? 'Token 套餐' : snapshot.plan.family === 'coding' ? 'Coding 套餐' : '无套餐')
  if (snapshot.plan.family === 'token') {
    const b = primaryBucket(snapshot)
    if (!b) return `${name}：额度同步中`
    const p = bucketPercentages(b)
    return `${name}：剩余 ${formatCompactBigInt(b.remaining)} / ${formatCompactBigInt(b.total)}（${formatPercent(p.remaining)}）`
  }
  if (snapshot.plan.family === 'coding') {
    return (
      snapshot.quota.windows
        .map((w) => {
          const p = windowPercentages(w)
          return `${windowLabel(w.id)} ${p.remaining == null ? '不限量' : `余 ${formatPercent(p.remaining)}（${formatCountdown(w.resets_at_ms, now)}重置）`}`
        })
        .join('；') || `${name}：暂无窗口数据`
    )
  }
  return `${name}：当前账号无有效 Plan 额度`
}
