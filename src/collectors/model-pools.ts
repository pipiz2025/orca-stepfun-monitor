import { formatPoolLabel } from '../pools'
import { postDashboard } from './dashboard'
import type { ExtraPoolQuota } from '../types'
import type { ExtraQuotaCollector, ExtraQuotaCollectorContext } from './types'

export const MODEL_POOL_SOURCE_ID = 'stepcode-model-pools'
const MAX_POOLS = 64
const MAX_INT64 = 9223372036854775807n
const MAX_TIME_MS = 8_640_000_000_000_000

type RecordValue = Record<string, unknown>

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pick(obj: RecordValue, snake: string, camel: string): unknown {
  if (obj[snake] !== undefined) return obj[snake]
  return obj[camel]
}

export function toNonNegativeInt(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
    const b = BigInt(value)
    return b <= MAX_INT64 ? String(b) : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d{1,19}$/.test(trimmed)) return null
    const b = BigInt(trimmed)
    return b <= MAX_INT64 ? String(b) : null
  }
  return null
}

export function toResetMs(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') return null
  const num = typeof value === 'number' ? value : /^\d{1,15}$/.test(String(value).trim()) ? Number(value) : NaN
  if (!Number.isFinite(num) || num <= 0) return null
  const ms = num < 1e11 ? Math.round(num * 1000) : Math.round(num)
  return ms <= MAX_TIME_MS ? ms : null
}

export function cleanToken(value: string, maxLen: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

export function poolPercentages(limit: string, used: string, remaining: string, leftRate: unknown): { used: number | null; remaining: number | null } {
  try {
    const total = BigInt(limit)
    const rem = BigInt(remaining)
    if (total > 0n) {
      const remBp = (rem * 10_000n + total / 2n) / total
      const remainingPct = Math.min(100, Math.max(0, Number(remBp) / 100))
      const usedPct = Math.round((100 - remainingPct) * 10) / 10
      return { used: usedPct, remaining: remainingPct }
    }
  } catch {
    // Fall back to left_rate below.
  }
  if (typeof leftRate === 'number' && Number.isFinite(leftRate) && leftRate >= -0.001 && leftRate <= 1.001) {
    const remainingPct = Math.min(100, Math.max(0, Math.round(leftRate * 10_000) / 100))
    return { used: Math.round((100 - remainingPct) * 10) / 10, remaining: remainingPct }
  }
  void used
  return { used: null, remaining: null }
}

/**
 * Decodes `QueryStepPlanRateLimit` response into generic model pools.
 * Accepts both snake_case (Connect JSON default here) and camelCase fields, and
 * never filters by pool_key — every server-reported pool is preserved.
 */
export function decodeModelPoolsPayload(
  raw: unknown,
  labelOverrides: Record<string, string> = {}
): { pools: ExtraPoolQuota[]; warnings: string[] } {
  if (!isRecord(raw)) throw new Error('模型池接口响应不是 JSON 对象')
  const rawList = pick(raw, 'model_pool_rate_limits', 'modelPoolRateLimits')
  if (!Array.isArray(rawList)) {
    throw new Error('模型池接口响应中缺少 model_pool_rate_limits 列表')
  }
  if (rawList.length > MAX_POOLS) throw new Error(`模型池数量超出上限（${rawList.length}）`)

  const warnings: string[] = []
  const byId = new Map<string, ExtraPoolQuota>()

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!isRecord(item)) {
      warnings.push(`第 ${i + 1} 个模型池条目格式无效，已跳过`)
      continue
    }
    const rawKey = pick(item, 'pool_key', 'poolKey')
    const poolKey = typeof rawKey === 'string' ? cleanToken(rawKey, 64) : ''
    if (!poolKey) {
      warnings.push(`第 ${i + 1} 个模型池缺少 pool_key，已跳过`)
      continue
    }

    const limit = toNonNegativeInt(item.limit)
    let used = toNonNegativeInt(item.used)
    let remaining = toNonNegativeInt(item.remaining)

    if (limit !== null && used !== null && remaining === null) {
      const rem = BigInt(limit) - BigInt(used)
      remaining = rem >= 0n ? String(rem) : '0'
    }
    if (limit !== null && remaining !== null && used === null) {
      const u = BigInt(limit) - BigInt(remaining)
      used = u >= 0n ? String(u) : '0'
    }
    if (limit === null || used === null || remaining === null) {
      warnings.push(`模型池「${poolKey}」额度字段不完整，已跳过`)
      continue
    }

    const windowRaw = item.window
    const window = typeof windowRaw === 'string' && cleanToken(windowRaw, 32) ? cleanToken(windowRaw, 32) : null
    const models = Array.isArray(item.models)
      ? item.models
          .filter((m): m is string => typeof m === 'string')
          .map((m) => cleanToken(m, 64))
          .filter(Boolean)
          .slice(0, 20)
      : []

    const { used: usedPct, remaining: remainingPct } = poolPercentages(
      limit,
      used,
      remaining,
      pick(item, 'left_rate', 'leftRate')
    )

    const id = `${MODEL_POOL_SOURCE_ID}:${poolKey}${window ? `:${window}` : ''}`
    byId.set(id, {
      id,
      poolKey,
      label: formatPoolLabel(poolKey, labelOverrides),
      models,
      window,
      limit,
      used,
      remaining,
      used_percent: usedPct,
      remaining_percent: remainingPct,
      resets_at_ms: toResetMs(pick(item, 'reset_time', 'resetTime')),
      source: MODEL_POOL_SOURCE_ID
    })
  }

  return { pools: Array.from(byId.values()), warnings }
}

export const modelPoolsCollector: ExtraQuotaCollector = {
  id: MODEL_POOL_SOURCE_ID,

  async collect(ctx: ExtraQuotaCollectorContext) {
    const { body } = await postDashboard(ctx, 'QueryStepPlanRateLimit')

    const decoded = decodeModelPoolsPayload(body, ctx.labelOverrides)
    return {
      pools: decoded.pools,
      warnings: decoded.warnings,
      sourceLabel: 'StepCode 控制台会话（step-login.json）'
    }
  }
}
