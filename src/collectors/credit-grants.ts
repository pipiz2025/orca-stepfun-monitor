import { poolPercentages, cleanToken, toNonNegativeInt, toResetMs } from './model-pools'
import { postDashboard } from './dashboard'
import type { ExtraPoolQuota } from '../types'
import type { ExtraQuotaCollector, ExtraQuotaCollectorContext } from './types'

export const CREDIT_GRANTS_SOURCE_ID = 'stepcode-credit-grants'
const MAX_GRANTS = 256

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Decodes ListMyCreditGrants grants into the existing extra-quota view. */
export function decodeCreditGrantsPayload(raw: unknown): { pools: ExtraPoolQuota[]; warnings: string[] } {
  if (!isRecord(raw)) throw new Error('赠送额度接口响应不是 JSON 对象')
  const grants = raw.grants
  if (!Array.isArray(grants)) throw new Error('赠送额度接口响应中缺少 grants 列表')
  if (grants.length > MAX_GRANTS) throw new Error(`赠送额度数量超出上限（${grants.length}）`)

  const warnings: string[] = []
  const pools: ExtraPoolQuota[] = []
  const ids = new Set<string>()
  for (let i = 0; i < grants.length; i++) {
    const item = grants[i]
    if (!isRecord(item)) {
      warnings.push(`第 ${i + 1} 个赠送额度条目格式无效，已跳过`)
      continue
    }
    const seriesCode = typeof item.series_code === 'string' ? cleanToken(item.series_code, 64) : ''
    if (!seriesCode) {
      warnings.push(`第 ${i + 1} 个赠送额度缺少 series_code，已跳过`)
      continue
    }
    const id = `${CREDIT_GRANTS_SOURCE_ID}:${seriesCode}`
    if (ids.has(id)) continue
    ids.add(id)

    const limit = toNonNegativeInt(item.credit_total)
    const used = toNonNegativeInt(item.credit_used)
    const remaining = toNonNegativeInt(item.credit_residual)
    if (limit === null || used === null || remaining === null) {
      warnings.push(`赠送额度「${seriesCode}」额度字段无效，已跳过`)
      continue
    }
    const percentages = poolPercentages(limit, used, remaining, null)
    const name = typeof item.name === 'string' ? cleanToken(item.name, 128) : ''
    const description = typeof item.usage_rule_desc === 'string' ? cleanToken(item.usage_rule_desc, 512) : null
    pools.push({
      id,
      poolKey: seriesCode,
      label: name || '赠送额度',
      models: [],
      window: null,
      limit,
      used,
      remaining,
      used_percent: percentages.used,
      remaining_percent: percentages.remaining,
      resets_at_ms: null,
      expires_at_ms: toResetMs(item.expire_at),
      kind: 'gift',
      description,
      source: CREDIT_GRANTS_SOURCE_ID
    })
  }
  return { pools, warnings }
}

export const creditGrantsCollector: ExtraQuotaCollector = {
  id: CREDIT_GRANTS_SOURCE_ID,

  async collect(ctx: ExtraQuotaCollectorContext) {
    const { body } = await postDashboard(ctx, 'ListMyCreditGrants')
    const decoded = decodeCreditGrantsPayload(body)
    return {
      pools: decoded.pools,
      warnings: decoded.warnings,
      sourceLabel: 'StepCode 控制台会话（step-login.json）'
    }
  }
}
