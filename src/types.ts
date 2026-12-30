export type PlanFamily = 'coding' | 'token' | 'none'
export type PlanState = 'known' | 'unavailable'
export type QuotaState = 'known' | 'partial'
export type RegionSetting = 'auto' | 'cn' | 'oversea'
export type StatusBarMetric = 'remainingPercent' | 'usedPercent' | 'remainingQuota'
export type Region = 'CN' | 'Global'

export type QuotaWindow = {
  id: 'five_hour' | 'weekly'
  limited: boolean
  used_percent: number | null
  resets_at_ms: number | null
}

export type CreditBucket = {
  type: string
  unsupported?: boolean
  total: string
  remaining: string
  used_percent: number | null
  resets_at_ms: number | null
  expires_at_ms: number | null
}

export type PlanUsageSnapshot = {
  schema_version: 1
  observed_at_ms: number
  scope: 'personal_account'
  account: { id: string }
  plan: {
    state: PlanState
    family: PlanFamily
    name: string | null
    subscription: { id: string; expires_at_ms: number | null } | null
  }
  quota: {
    state: QuotaState
    allowed: boolean
    reason: string | null
    windows: QuotaWindow[]
    credit_buckets: CreditBucket[] | null
  }
}

export type StatusBarMetricSetting = StatusBarMetric

export type PluginSettings = {
  refreshIntervalMinutes: number
  statusBarMetric: StatusBarMetric
  warnRemainingPercent: number
  dangerRemainingPercent: number
  region: RegionSetting
  authFilePath: string
  notifyOnLowQuota: boolean
  showPoolsInStatusBar: boolean
  maxPoolsInStatusBar: number
  poolLabelsJson: string
  sessionFilePath: string
}

export const DEFAULT_SETTINGS: PluginSettings = {
  refreshIntervalMinutes: 1,
  statusBarMetric: 'remainingPercent',
  warnRemainingPercent: 20,
  dangerRemainingPercent: 10,
  region: 'auto',
  authFilePath: '',
  notifyOnLowQuota: false,
  showPoolsInStatusBar: true,
  maxPoolsInStatusBar: 3,
  poolLabelsJson: '',
  sessionFilePath: ''
}

/**
 * A single model-specific quota pool returned dynamically by the provider
 * (e.g. pool_key `deepseek`, or any future pool key — never hardcoded in UI logic).
 */
export type ExtraPoolQuota = {
  id: string
  poolKey: string
  label: string
  models: string[]
  window: string | null
  limit: string
  used: string
  remaining: string
  used_percent: number | null
  remaining_percent: number | null
  resets_at_ms: number | null
  source: string
  kind?: 'gift'
  expires_at_ms?: number | null
  description?: string | null
}

export type ExtraPoolsStatus = 'idle' | 'loading' | 'ready' | 'stale' | 'unavailable'

export type ExtraPoolsView = {
  status: ExtraPoolsStatus
  pools: ExtraPoolQuota[]
  updatedAt: number | null
  error: string | null
  sourceLabel: string
}

export type EditableSettingKey = keyof PluginSettings

export type AuthView = {
  available: boolean
  source: 'manual' | 'stepcode' | null
  label: string
  profile: string | null
  region: Region | null
  reason: string | null
}

export type StatusView = {
  state: 'idle' | 'loading' | 'ready' | 'stale' | 'error' | 'unconfigured'
  auth: AuthView
  snapshot: PlanUsageSnapshot | null
  fetchedAt: number | null
  lastAttemptAt: number | null
  nextRefreshAt: number | null
  error: string | null
  needsLogin: boolean
  settings: PluginSettings
  statusBarText: string
  extra?: ExtraPoolsView
}

export type StatusBarModel = {
  text: string
  icon: 'gauge' | 'warning'
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
}
