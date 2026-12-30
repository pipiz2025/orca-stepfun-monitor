import { formatCompactBigInt, formatCountdown, formatPercent } from './format'
import type { ExtraPoolQuota, PluginSettings, StatusBarModel } from './types'

/**
 * Purely cosmetic brand casing for common slugs (never used to filter or decide
 * which pools exist — unknown pool_key values fall through to generic formatting).
 */
const BRAND_CASING: Record<string, string> = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  chatgpt: 'ChatGPT',
  kimi: 'Kimi',
  moonshot: 'Moonshot',
  qwen: 'Qwen',
  glm: 'GLM',
  zhipu: '智谱',
  claude: 'Claude',
  anthropic: 'Anthropic',
  minimax: 'MiniMax',
  gemini: 'Gemini',
  grok: 'Grok',
  llama: 'Llama',
  doubao: 'Doubao',
  hunyuan: '混元',
  ai: 'AI',
  llm: 'LLM',
  api: 'API'
}

function cleanInline(value: string, maxLen: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

export function formatPoolLabel(poolKey: string, overrides: Record<string, string> = {}): string {
  const key = cleanInline(poolKey, 64)
  if (!key) return '专属额度'
  const custom = overrides[key]
  if (typeof custom === 'string' && cleanInline(custom, 32)) return cleanInline(custom, 32)
  // If the key is already human-readable Chinese, keep it verbatim.
  if (/[㐀-鿿]/.test(key)) return key
  const words = key.split(/[-_\s]+/).filter(Boolean)
  if (!words.length) return key
  return words
    .map((word) => {
      const lower = word.toLowerCase()
      if (BRAND_CASING[lower]) return BRAND_CASING[lower]
      return word.charAt(0).toUpperCase() + word.slice(1)
    })
    .join(' ')
}

export function parsePoolLabelOverrides(json: string): {
  overrides: Record<string, string>
  error: string | null
} {
  const text = (json ?? '').trim()
  if (!text) return { overrides: {}, error: null }
  if (text.length > 4096) return { overrides: {}, error: '模型池简称 JSON 过长（最多 4096 字符）' }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { overrides: {}, error: '模型池简称应为 JSON 对象，如 {"pool_key":"简称"}' }
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && k.trim() && v.trim()) out[cleanInline(k, 64)] = cleanInline(v, 32)
    }
    return { overrides: out, error: null }
  } catch {
    return { overrides: {}, error: '模型池简称 JSON 格式错误（应为 {"pool_key":"简称"}）' }
  }
}

export function applyLabelOverrides(
  pools: ExtraPoolQuota[],
  overrides: Record<string, string>
): ExtraPoolQuota[] {
  if (!Object.keys(overrides).length) return pools
  return pools.map((p) => p.kind === 'gift' ? p : { ...p, label: formatPoolLabel(p.poolKey, overrides) })
}

/** Human label for pool reset windows; unknown windows fall back to the raw value. */
export function poolWindowLabel(window: string | null): string {
  if (!window) return ''
  switch (window.toLowerCase()) {
    case 'month':
    case 'monthly':
    case '1m':
      return '月度'
    case 'week':
    case 'weekly':
    case '7d':
      return '每周'
    case 'day':
    case 'daily':
    case '1d':
      return '每日'
    case 'five_hour':
    case '5h':
      return '5 小时'
    default:
      return window
  }
}

function round1(value: number | null): string | null {
  return value == null || !Number.isFinite(value) ? null : String(Math.round(value * 10) / 10)
}

/** Short text appended to the bottom status bar for one pool. */
export function poolStatusSegment(
  pool: ExtraPoolQuota,
  settings: Pick<PluginSettings, 'statusBarMetric'>
): string {
  if (settings.statusBarMetric === 'usedPercent') {
    const used = round1(pool.used_percent)
    return `${pool.label}用${used != null ? `${used}%` : '--'}`
  }
  const rem = round1(pool.remaining_percent)
  return `${pool.label}余${rem != null ? `${rem}%` : '--'}`
}

/** Pools shown in the status bar (also drives tone severity so hidden +N items don't color the bar). */
export function modelPoolsForStatusBar(pools: ExtraPoolQuota[]): ExtraPoolQuota[] {
  return pools.filter((p) => p.kind !== 'gift')
}

export function visiblePoolsForStatusBar(pools: ExtraPoolQuota[], settings: PluginSettings): ExtraPoolQuota[] {
  pools = modelPoolsForStatusBar(pools)
  if (!pools.length || settings.showPoolsInStatusBar === false) return []
  const max = Math.min(6, Math.max(1, Math.round(settings.maxPoolsInStatusBar) || 3))
  return pools.slice(0, max)
}

/** Ordered pool segments limited by maxPoolsInStatusBar; appends "+N" when truncated. */
export function poolStatusSegments(pools: ExtraPoolQuota[], settings: PluginSettings): string[] {
  const modelPools = modelPoolsForStatusBar(pools)
  const shown = visiblePoolsForStatusBar(modelPools, settings)
  if (!shown.length) return []
  const segments = shown.map((p) => poolStatusSegment(p, settings))
  if (modelPools.length > shown.length) segments.push(`+${modelPools.length - shown.length}`)
  return segments
}

/** Compact one-line summary for status bar tooltip (kept short to fit 256-char budget). */
export function poolTooltipLine(pool: ExtraPoolQuota, now: number): string {
  const win = poolWindowLabel(pool.window)
  const reset = pool.resets_at_ms ? ` ${formatCountdown(pool.resets_at_ms, now)}重置` : ''
  return `${pool.label}专属${win ? `（${win}）` : ''}余${formatPercent(pool.remaining_percent)}·剩${formatCompactBigInt(pool.remaining)}/${formatCompactBigInt(pool.limit)}${reset}`
}

export function poolRiskTone(
  pool: ExtraPoolQuota,
  settings: Pick<PluginSettings, 'warnRemainingPercent' | 'dangerRemainingPercent'>
): StatusBarModel['tone'] {
  const rem = pool.remaining_percent
  if (rem == null) return 'neutral'
  if (rem <= settings.dangerRemainingPercent) return 'danger'
  if (rem <= settings.warnRemainingPercent) return 'warning'
  return 'neutral'
}

const TONE_SEVERITY: Record<StatusBarModel['tone'], number> = {
  neutral: 0,
  success: 0,
  accent: 1,
  warning: 2,
  danger: 3
}

export function combineTones(a: StatusBarModel['tone'], b: StatusBarModel['tone']): StatusBarModel['tone'] {
  return TONE_SEVERITY[b] > TONE_SEVERITY[a] ? b : a
}

export function crossedPoolsBoundary(pools: ExtraPoolQuota[], updatedAt: number, now = Date.now()): boolean {
  return pools.some((p) => {
    const boundaries = [p.resets_at_ms, p.kind === 'gift' ? p.expires_at_ms : null]
    return boundaries.some((at) => at != null && at <= now && updatedAt < at)
  })
}

export function summarizePools(pools: ExtraPoolQuota[]): string {
  if (!pools.length) return '暂无专属模型池额度'
  return pools
    .map((p) => `${p.label}余 ${formatPercent(p.remaining_percent)}（剩 ${formatCompactBigInt(p.remaining)}）`)
    .join('；')
}
