export function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatDateTime(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatTimeHMS(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatClock(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0分钟'
  const totalMinutes = Math.floor(ms / 60_000)
  if (totalMinutes < 1) return `${Math.max(1, Math.ceil(ms / 1000))}秒`
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`
  if (hours > 0) return minutes > 0 ? `${hours}小时${minutes}分` : `${hours}小时`
  return `${minutes}分钟`
}

export function formatCountdown(targetMs: number | null | undefined, now = Date.now()): string {
  if (targetMs == null) return '—'
  const diff = targetMs - now
  if (diff <= 0) return '即将刷新'
  return `${formatDuration(diff)}后`
}

export function formatBigIntGrouped(value: string | bigint): string {
  let v: bigint
  try {
    v = typeof value === 'bigint' ? value : BigInt(value)
  } catch {
    return String(value)
  }
  const negative = v < 0n
  const abs = negative ? -v : v
  const digits = abs.toString(10).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return negative ? `-${digits}` : digits
}

/** Exact BigInt scaling with at most 2 decimal places and 亿/万 compact suffixes. */
export function formatCompactBigInt(value: string | bigint): string {
  let v: bigint
  try {
    v = typeof value === 'bigint' ? value : BigInt(value)
  } catch {
    return String(value)
  }
  const negative = v < 0n
  const abs = negative ? -v : v
  let out: string
  if (abs >= 100_000_000n) {
    out = `${formatScaled(abs, 100_000_000n)}亿`
  } else if (abs >= 10_000n) {
    out = `${formatScaled(abs, 10_000n)}万`
  } else {
    out = abs.toString(10)
  }
  return negative ? `-${out}` : out
}

function formatScaled(abs: bigint, unit: bigint): string {
  const hundredths = (abs * 100n + unit / 2n) / unit
  const whole = hundredths / 100n
  const frac = Number(hundredths % 100n)
  const wholeStr = whole.toString(10).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (frac === 0) return wholeStr
  const fracStr = frac < 10 ? `0${frac}` : String(frac)
  return `${wholeStr}.${fracStr.replace(/0$/, '')}`
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(digits).replace(/\.0$/, '')}%`
}

export function consoleUrlFor(region: 'CN' | 'Global' | null): string {
  return region === 'Global' ? 'https://platform.stepfun.ai/step-plan' : 'https://platform.stepfun.com/step-plan'
}
