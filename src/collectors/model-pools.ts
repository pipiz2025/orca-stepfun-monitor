import { formatPoolLabel } from '../pools'
import { getWebSession } from '../session'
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

function toNonNegativeInt(value: unknown): string | null {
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

function toResetMs(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') return null
  const num = typeof value === 'number' ? value : /^\d{1,15}$/.test(String(value).trim()) ? Number(value) : NaN
  if (!Number.isFinite(num) || num <= 0) return null
  const ms = num < 1e11 ? Math.round(num * 1000) : Math.round(num)
  return ms <= MAX_TIME_MS ? ms : null
}

function cleanToken(value: string, maxLen: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

function poolPercentages(limit: string, used: string, remaining: string, leftRate: unknown): { used: number | null; remaining: number | null } {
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
    const sessionRes = await getWebSession({
      sessionFilePath: ctx.sessionFilePath,
      authFilePath: ctx.authFilePath,
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.timeoutMs
    })
    if (!sessionRes.ok) {
      throw new Error(sessionRes.reason)
    }
    const s = sessionRes.session
    const cookieToken = `Oasis-Token=${s.accessToken}...${s.refreshToken}`
    const url = `${s.authBaseUrl}/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit`

    const controller = new AbortController()
    const timeoutMs = ctx.timeoutMs ?? 12_000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (timer && typeof timer === 'object' && 'unref' in timer) (timer as { unref: () => void }).unref()

    let res: Response
    try {
      res = await ctx.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          Cookie: cookieToken,
          'Oasis-Token': `${s.accessToken}...${s.refreshToken}`,
          'Oasis-appID': s.appId,
          'Oasis-Platform': 'web',
          'Oasis-Webid': s.deviceId,
          Origin: s.authBaseUrl,
          Referer: `${s.authBaseUrl}/`
        },
        body: '{}',
        signal: controller.signal
      })
    } catch (err) {
      const isAbort = (err as { name?: string } | null)?.name === 'AbortError'
      throw new Error(isAbort ? '查询专属模型池额度超时' : '查询专属模型池额度网络失败')
    } finally {
      clearTimeout(timer)
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(`控制台会话查询专属额度未授权（HTTP ${res.status}），可在终端运行 step login 刷新登录态`)
    }
    if (res.status === 429) {
      throw new Error('专属模型池接口请求过于频繁（HTTP 429），稍后自动重试')
    }
    if (!res.ok) {
      throw new Error(`查询专属模型池额度失败（HTTP ${res.status}）`)
    }

    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new Error('专属模型池接口返回了非 JSON 内容')
    }
    const decoded = decodeModelPoolsPayload(body, ctx.labelOverrides)
    return {
      pools: decoded.pools,
      warnings: decoded.warnings,
      sourceLabel: 'StepCode 控制台会话（step-login.json）'
    }
  }
}
