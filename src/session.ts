import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, statSync, utimesSync, writeFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

export type WebSession = {
  accessToken: string
  refreshToken: string
  appId: string
  deviceId: string
  profile: string
  authBaseUrl: string
}

export type WebSessionResult =
  | { ok: true; session: WebSession }
  | { ok: false; reason: string; needsRelogin: boolean }

type EnvLike = Record<string, string | undefined>
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

type LoginStateFile = {
  version?: number
  profile?: string
  appId?: string
  deviceId?: string
  accessToken?: string
  refreshToken?: string
  accessExpiresAt?: number
  refreshExpiresAt?: number
}

const DEFAULT_CN_AUTH_BASE = 'https://platform.stepfun.com'
const DEFAULT_OVERSEA_AUTH_BASE = 'https://platform.stepfun.ai'
const DEFAULT_APP_ID = '10300'
const SKEW_SECONDS = 300
const REFRESH_EXPIRY_SKEW_SECONDS = 3600
const LOCK_STALE_MS = 10_000
const LOCK_TIMEOUT_MS = 4_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expandHome(input: string, home: string): string {
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2))
  return input
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function decodeJwtExp(token: string | undefined): number | undefined {
  if (!token) return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const decoded = JSON.parse(atob(padded)) as unknown
    if (isRecord(decoded) && typeof decoded.exp === 'number' && Number.isFinite(decoded.exp)) {
      return Math.floor(decoded.exp)
    }
  } catch {
    // Ignore unparseable JWT payloads.
  }
  return undefined
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

function accessExpiresAtOf(state: LoginStateFile): number {
  if (typeof state.accessExpiresAt === 'number' && Number.isFinite(state.accessExpiresAt) && state.accessExpiresAt > 0) {
    return state.accessExpiresAt
  }
  return decodeJwtExp(state.accessToken) ?? 0
}

function refreshExpiresAtOf(state: LoginStateFile): number | undefined {
  if (typeof state.refreshExpiresAt === 'number' && Number.isFinite(state.refreshExpiresAt) && state.refreshExpiresAt > 0) {
    return state.refreshExpiresAt
  }
  return decodeJwtExp(state.refreshToken)
}

export function authBaseUrlForProfile(profile: string, env: EnvLike = process.env): string {
  const oversea = profile.includes('oversea')
  const override = oversea
    ? env.STEPCODE_DEVCENTER_AUTH_OVERSEA_URL?.trim()
    : env.STEPCODE_DEVCENTER_AUTH_CN_URL?.trim()
  if (override) return override.replace(/\/+$/, '')
  return oversea ? DEFAULT_OVERSEA_AUTH_BASE : DEFAULT_CN_AUTH_BASE
}

export function sessionCandidatePaths(options: {
  sessionFilePath?: string
  authFilePath?: string
  env?: EnvLike
  homeDir?: string
} = {}): string[] {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const explicit = options.sessionFilePath?.trim()
  if (explicit) {
    const expanded = expandHome(explicit, home)
    return [isAbsolute(expanded) ? expanded : join(home, expanded)]
  }
  const out: string[] = []
  const add = (p: string | undefined) => {
    if (p && !out.includes(p)) out.push(p)
  }
  const envPath = env.STEPCODE_LOGIN_STATE_PATH?.trim()
  if (envPath) add(expandHome(envPath, home))
  const authPath = options.authFilePath?.trim() || env.STEPCODE_AUTH_PATH?.trim()
  if (authPath) add(join(dirname(expandHome(authPath, home)), 'step-login.json'))
  add(join(home, '.stepcode', 'step-login.json'))
  add(join(home, '.stepcode', 'agent', 'step-login.json'))
  return out
}

export function resolveSessionFilePath(options: {
  sessionFilePath?: string
  authFilePath?: string
  env?: EnvLike
  homeDir?: string
} = {}): string {
  const candidates = sessionCandidatePaths(options)
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
}

function parseLoginState(raw: string): LoginStateFile | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    return parsed as LoginStateFile
  } catch {
    return null
  }
}

function toSession(state: LoginStateFile): WebSession | null {
  if (typeof state.accessToken !== 'string' || !state.accessToken.trim()) return null
  if (typeof state.refreshToken !== 'string' || !state.refreshToken.trim()) return null
  if (typeof state.deviceId !== 'string' || !state.deviceId.trim()) return null
  const profile = typeof state.profile === 'string' && state.profile.trim() ? state.profile.trim() : 'step_plan'
  return {
    accessToken: state.accessToken.trim(),
    refreshToken: state.refreshToken.trim(),
    appId: typeof state.appId === 'string' && state.appId.trim() ? state.appId.trim() : DEFAULT_APP_ID,
    deviceId: state.deviceId.trim(),
    profile,
    authBaseUrl: authBaseUrlForProfile(profile)
  }
}

/** Compatible with proper-lockfile's `${file}.lock` directory locks used by StepCode CLI. */
async function acquireLock(lockDir: string): Promise<() => void> {
  const start = Date.now()
  let acquired = false
  while (!acquired) {
    try {
      mkdirSync(lockDir)
      acquired = true
    } catch (err) {
      const code = (err as { code?: string } | null)?.code
      if (code && code !== 'EEXIST') {
        // If mkdir fails for a non-lock reason, fail fast.
        throw err
      }
      try {
        const st = statSync(lockDir)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockDir, { recursive: true, force: true })
          continue
        }
      } catch {
        // Lock disappeared between stat/mkdir — retry immediately.
        continue
      }
      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        throw new Error('控制台会话文件正被其他程序刷新，请稍后重试')
      }
      await sleep(25)
    }
  }
  let released = false
  const touchTimer = setInterval(() => {
    if (released) return
    try {
      const now = new Date()
      utimesSync(lockDir, now, now)
    } catch {
      // Best effort.
    }
  }, 3_000)
  if (touchTimer && typeof touchTimer === 'object' && 'unref' in touchTimer) {
    ;(touchTimer as { unref: () => void }).unref()
  }
  return () => {
    released = true
    clearInterval(touchTimer)
    try {
      rmSync(lockDir, { recursive: true, force: true })
    } catch {
      // Best effort.
    }
  }
}

async function writeLoginStateAtomic(filePath: string, state: LoginStateFile): Promise<void> {
  const pid = (globalThis as { process?: { pid?: number } }).process?.pid ?? 0
  const tmp = `${filePath}.${pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, filePath)
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // Windows ACLs may not support chmod; ignore.
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // Ignore cleanup error.
    }
    throw err
  }
}

type RefreshOutcome =
  | { ok: true; state: LoginStateFile }
  | { ok: false; reason: string; needsRelogin: boolean }

async function callRefreshToken(
  state: LoginStateFile,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<RefreshOutcome> {
  const accessToken = state.accessToken?.trim() ?? ''
  const refreshToken = state.refreshToken?.trim() ?? ''
  const appId = state.appId?.trim() || DEFAULT_APP_ID
  const deviceId = state.deviceId?.trim() ?? ''
  const profile = state.profile?.trim() || 'step_plan'
  const authBaseUrl = authBaseUrlForProfile(profile)
  const cookieToken = `Oasis-Token=${accessToken}...${refreshToken}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (timer && typeof timer === 'object' && 'unref' in timer) (timer as { unref: () => void }).unref()
  let res: Response
  try {
    res = await fetchImpl(`${authBaseUrl}/passport/proto.api.passport.v1.PassportService/RefreshToken`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        Cookie: cookieToken,
        'Oasis-Token': `${accessToken}...${refreshToken}`,
        'Oasis-appID': appId,
        'Oasis-Platform': 'web',
        'Oasis-Webid': deviceId,
        Origin: authBaseUrl,
        Referer: `${authBaseUrl}/`
      },
      body: '{}',
      signal: controller.signal
    })
  } catch (err) {
    const isAbort = (err as { name?: string } | null)?.name === 'AbortError'
    return {
      ok: false,
      needsRelogin: false,
      reason: isAbort ? '刷新控制台登录态超时' : '刷新控制台登录态网络失败'
    }
  } finally {
    clearTimeout(timer)
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, needsRelogin: true, reason: '控制台登录态已失效，请在终端重新运行 step login' }
  }
  if (!res.ok) {
    return { ok: false, needsRelogin: false, reason: `刷新控制台登录态失败（HTTP ${res.status}）` }
  }

  let body: unknown
  try {
    body = await res.json()
  } catch {
    return { ok: false, needsRelogin: false, reason: '刷新控制台登录态返回了非 JSON 内容' }
  }
  if (!isRecord(body) || !isRecord(body.accessToken) || typeof body.accessToken.raw !== 'string' || !body.accessToken.raw) {
    return { ok: false, needsRelogin: false, reason: '刷新控制台登录态响应缺少 accessToken' }
  }
  const accessMode = body.accessToken.mode
  if (typeof accessMode === 'number' && accessMode !== 2) {
    return { ok: false, needsRelogin: true, reason: '控制台登录态刷新未返回登录令牌，请重新运行 step login' }
  }
  const nextAt = body.accessToken.raw
  const nextRt =
    isRecord(body.refreshToken) && typeof body.refreshToken.raw === 'string' && body.refreshToken.raw
      ? body.refreshToken.raw
      : refreshToken
  const durationRaw = Number(body.accessToken.duration)
  const durationSec = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.floor(durationRaw) : 1800
  const nextRtExp = decodeJwtExp(nextRt)

  const committed: LoginStateFile = {
    ...state,
    version: typeof state.version === 'number' ? state.version : 1,
    accessToken: nextAt,
    refreshToken: nextRt,
    accessExpiresAt: nowSeconds() + durationSec
  }
  if (nextRtExp !== undefined) committed.refreshExpiresAt = nextRtExp
  else delete committed.refreshExpiresAt
  return { ok: true, state: committed }
}

async function refreshUnderLock(
  filePath: string,
  before: LoginStateFile,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<WebSessionResult> {
  const release = await acquireLock(`${filePath}.lock`)
  try {
    const latest = parseLoginState(readFileSync(filePath, 'utf8')) ?? before
    // Another process (StepCode CLI or this plugin) already rotated the token.
    if (latest.refreshToken !== before.refreshToken && latest.accessToken) {
      const session = toSession(latest)
      if (session) return { ok: true, session }
    }
    const rtExp = refreshExpiresAtOf(latest)
    if (rtExp !== undefined && rtExp + REFRESH_EXPIRY_SKEW_SECONDS <= nowSeconds()) {
      return { ok: false, needsRelogin: true, reason: 'StepCode 控制台登录态已过期，请在终端重新运行 step login' }
    }
    const outcome = await callRefreshToken(latest, fetchImpl, timeoutMs)
    if (!outcome.ok) return outcome
    await writeLoginStateAtomic(filePath, outcome.state)
    const session = toSession(outcome.state)
    if (!session) return { ok: false, needsRelogin: false, reason: '刷新后的控制台会话格式不完整' }
    return { ok: true, session }
  } finally {
    release()
  }
}

const inFlightRefreshes = new Map<string, Promise<WebSessionResult>>()

/**
 * Reads `step-login.json` (StepCode web session) and refreshes the short-lived
 * access token when needed. Never throws for expected auth/network failures.
 */
export async function getWebSession(options: {
  sessionFilePath?: string
  authFilePath?: string
  env?: EnvLike
  homeDir?: string
  fetchImpl?: FetchLike
  timeoutMs?: number
} = {}): Promise<WebSessionResult> {
  const filePath = resolveSessionFilePath(options)
  if (!existsSync(filePath)) {
    return {
      ok: false,
      needsRelogin: true,
      reason: '未找到 StepCode 控制台会话（~/.stepcode/step-login.json），在终端执行 step login 后可自动开启专属额度监控'
    }
  }
  let state: LoginStateFile | null
  try {
    state = parseLoginState(readFileSync(filePath, 'utf8'))
  } catch {
    state = null
  }
  if (!state || typeof state.accessToken !== 'string' || !state.accessToken || typeof state.refreshToken !== 'string' || !state.refreshToken) {
    return { ok: false, needsRelogin: true, reason: 'StepCode 控制台会话文件无效，请重新运行 step login' }
  }
  const session = toSession(state)
  if (!session) {
    return { ok: false, needsRelogin: true, reason: 'StepCode 控制台会话缺少 deviceId 等字段，请重新运行 step login' }
  }

  const nowSec = nowSeconds()
  const rtExp = refreshExpiresAtOf(state)
  if (rtExp !== undefined && rtExp + REFRESH_EXPIRY_SKEW_SECONDS <= nowSec) {
    return { ok: false, needsRelogin: true, reason: 'StepCode 控制台登录态已过期，请在终端重新运行 step login' }
  }
  if (accessExpiresAtOf(state) - SKEW_SECONDS > nowSec) {
    return { ok: true, session }
  }

  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const existing = inFlightRefreshes.get(filePath)
  if (existing) return existing
  const run = refreshUnderLock(filePath, state, fetchImpl, options.timeoutMs ?? 12_000).finally(() => {
    inFlightRefreshes.delete(filePath)
  })
  inFlightRefreshes.set(filePath, run)
  return run
}
