import type { ExtraPoolQuota } from '../types'
import { creditGrantsCollector } from './credit-grants'
import { modelPoolsCollector } from './model-pools'
import type { ExtraQuotaCollector, ExtraQuotaCollectorContext } from './types'

/**
 * Registry of extra quota collectors. Add future quota sources (new pool families,
 * bonus pools, etc.) here — worker, status bar and panel are fully data-driven.
 */
const collectors: ExtraQuotaCollector[] = [modelPoolsCollector, creditGrantsCollector]

export function listExtraQuotaCollectors(): readonly ExtraQuotaCollector[] {
  return collectors
}

export function registerExtraQuotaCollector(collector: ExtraQuotaCollector): void {
  if (!collectors.some((c) => c.id === collector.id)) collectors.push(collector)
}

export type CollectExtraQuotasResult = {
  pools: ExtraPoolQuota[]
  /** Non-fatal warnings/errors. Only fatal when `pools` is empty AND all collectors failed. */
  warnings: string[]
  /** True if at least one collector succeeded and returned without error. */
  anySucceeded: boolean
  sourceLabel: string
}

export async function collectExtraQuotas(ctx: ExtraQuotaCollectorContext): Promise<CollectExtraQuotasResult> {
  const results = await Promise.all(
    collectors.map(async (collector) => {
      try {
        const out = await collector.collect(ctx)
        return { ok: true as const, pools: out.pools, warnings: out.warnings ?? [], sourceLabel: out.sourceLabel ?? '' }
      } catch (err) {
        return {
          ok: false as const,
          pools: [] as ExtraPoolQuota[],
          warnings: [err instanceof Error ? err.message : String(err)],
          sourceLabel: ''
        }
      }
    })
  )

  const merged = new Map<string, ExtraPoolQuota>()
  const warnings: string[] = []
  let anySucceeded = false
  let sourceLabel = ''
  for (const r of results) {
    if (r.ok) {
      anySucceeded = true
      if (r.sourceLabel && !sourceLabel) sourceLabel = r.sourceLabel
    }
    for (const p of r.pools) merged.set(p.id, p)
    for (const w of r.warnings) if (w && !warnings.includes(w)) warnings.push(w)
  }

  return { pools: Array.from(merged.values()), warnings, anySucceeded, sourceLabel }
}
