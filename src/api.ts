import { decodePlanUsage } from './quota'
import type { PlanUsageSnapshot } from './types'

const MAX_BODY_CHARS = 256 * 1024

export type FetchUsageResult =
  | { ok: true; snapshot: PlanUsageSnapshot }
  | { ok: false; error: string; needsLogin?: boolean; retryAfterMs?: number; httpStatus?: number }

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) return Math.max(1, Number(trimmed)) * 1000
  const when = Date.parse(trimmed)
  if (Number.isFinite(when)) return Math.max(1000, when - now)
  return undefined
}

export async function fetchPlanUsage(options: {
  endpoint: string
  token: string
  uid?: string | null
  timeoutMs?: number
  fetchImpl?: FetchLike
  now?: () => number
}): Promise<FetchUsageResult> {
  const doFetch: FetchLike = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const now = options.now ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? 12_000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  let response: Response
  try {
    response = await doFetch(options.endpoint, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${options.token}` },
      redirect: 'error',
      signal: controller.signal
    })
  } catch (error) {
    clearTimeout(timer)
    const message = error instanceof Error ? error.message : String(error)
    if (controller.signal.aborted || /abort/i.test(message)) {
      return { ok: false, error: `查询超时（${Math.round(timeoutMs / 1000)} 秒未响应），请稍后重试` }
    }
    return { ok: false, error: `网络连接失败：${message.slice(0, 120)}` }
  }
  clearTimeout(timer)

  const status = response.status
  if (status < 200 || status >= 300) {
    // Drain body briefly for context, never echo request headers/token.
    const retryAfterMs = status === 429 ? parseRetryAfter(response.headers.get('retry-after'), now()) : undefined
    if (status === 401) {
      return { ok: false, error: '登录凭证已失效（HTTP 401），请重新运行 step login 或更新手动 Token', needsLogin: true, httpStatus: 401 }
    }
    if (status === 403) {
      return { ok: false, error: '该凭证不支持查询个人 Plan 额度（HTTP 403），请确认已订阅 Step Plan 且使用 Plan 登录', needsLogin: true, httpStatus: 403 }
    }
    if (status === 404) {
      return { ok: false, error: '套餐额度接口不存在（HTTP 404），请检查查询区域设置是否正确', httpStatus: 404 }
    }
    if (status === 429) {
      const sec = retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 60
      return { ok: false, error: `查询过于频繁（HTTP 429），约 ${sec} 秒后自动重试`, retryAfterMs, httpStatus: 429 }
    }
    return { ok: false, error: `额度查询失败（HTTP ${status}）`, httpStatus: status }
  }

  let text: string
  try {
    text = await response.text()
  } catch {
    return { ok: false, error: '读取额度响应失败' }
  }
  if (text.length > MAX_BODY_CHARS) return { ok: false, error: '额度响应过大，已忽略' }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: '额度接口返回的不是有效 JSON' }
  }

  try {
    const snapshot = decodePlanUsage(raw, now())
    if (options.uid && BigInt(snapshot.account.id) !== BigInt(options.uid)) {
      return { ok: false, error: '额度账号与当前 StepCode 登录账号不一致（可能切换过账号）' }
    }
    return { ok: true, snapshot }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '额度数据解析失败' }
  }
}
