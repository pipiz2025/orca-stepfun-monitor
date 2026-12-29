import type { ExtraPoolQuota } from '../types'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type ExtraQuotaCollectorContext = {
  /** Explicit step-login.json path override (empty = auto-discover). */
  sessionFilePath?: string
  /** Explicit auth.json path (used to find a sibling step-login.json when customized). */
  authFilePath?: string
  /** User-configured label overrides keyed by pool_key. */
  labelOverrides: Record<string, string>
  fetchImpl: FetchLike
  timeoutMs?: number
}

export type ExtraQuotaCollectorResult = {
  pools: ExtraPoolQuota[]
  /** Non-fatal notices (e.g. skipped malformed items); pools still render. */
  warnings?: string[]
  /** Human-readable data source label for panel diagnostics. */
  sourceLabel?: string
}

export interface ExtraQuotaCollector {
  readonly id: string
  collect(ctx: ExtraQuotaCollectorContext): Promise<ExtraQuotaCollectorResult>
}
