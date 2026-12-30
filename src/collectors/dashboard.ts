import { getWebSession, type WebSession } from '../session'
import type { FetchLike } from './types'

/** Shared Oasis web-session POST transport for StepCode dashboard endpoints. */
export async function postDashboard(
  ctx: { sessionFilePath?: string; authFilePath?: string; fetchImpl: FetchLike; timeoutMs?: number },
  method: string
): Promise<{ session: WebSession; body: unknown }> {
  const sessionRes = await getWebSession({
    sessionFilePath: ctx.sessionFilePath,
    authFilePath: ctx.authFilePath,
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.timeoutMs
  })
  if (!sessionRes.ok) throw new Error(sessionRes.reason)

  const s = sessionRes.session
  const token = `${s.accessToken}...${s.refreshToken}`
  const controller = new AbortController()
  const timeoutMs = ctx.timeoutMs ?? 12_000
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (timer && typeof timer === 'object' && 'unref' in timer) (timer as { unref: () => void }).unref()

  let res: Response
  try {
    res = await ctx.fetchImpl(`${s.authBaseUrl}/api/step.openapi.devcenter.Dashboard/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        Cookie: `Oasis-Token=${token}`,
        'Oasis-Token': token,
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
    throw new Error(isAbort ? '查询额度超时' : '查询额度网络失败')
  } finally {
    clearTimeout(timer)
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error(`控制台会话查询额度未授权（HTTP ${res.status}），可在终端运行 step login 刷新登录态`)
  }
  if (res.status === 429) {
    throw new Error('额度接口请求过于频繁（HTTP 429），稍后自动重试')
  }
  if (!res.ok) throw new Error(`查询额度失败（HTTP ${res.status}）`)

  let body: unknown
  try {
    body = await res.json()
  } catch {
    throw new Error('额度接口返回了非 JSON 内容')
  }
  return { session: s, body }
}
