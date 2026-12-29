import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Region, RegionSetting } from './types'

export type Credential =
  | {
      ok: true
      token: string
      endpoint: string
      source: 'manual' | 'stepcode'
      sourceLabel: string
      profile: string
      region: Region
      uid: string | null
    }
  | {
      ok: false
      reason: string
      sourceLabel: string
      profile: string | null
      region: Region | null
      source: 'manual' | 'stepcode' | null
    }

export const DEFAULT_CN_BASE = 'https://api.stepfun.com/step_plan'
export const DEFAULT_OVERSEA_BASE = 'https://api.stepfun.ai/step_plan'

type EnvLike = Record<string, string | undefined>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function expandHome(input: string, home: string): string {
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2))
  return input
}

export function shortenHome(filePath: string, home = homedir()): string {
  const norm = (s: string) => s.replace(/\\/g, '/')
  const f = norm(filePath)
  const h = norm(home).replace(/\/$/, '')
  if (h && f.toLowerCase().startsWith(h.toLowerCase() + '/')) {
    return `~${f.slice(h.length)}`
  }
  return filePath
}

export function authCandidatePaths(options: {
  authFilePath?: string
  env?: EnvLike
  homeDir?: string
}): string[] {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const explicit = options.authFilePath?.trim()
  if (explicit) {
    return [isAbsolute(expandHome(explicit, home)) ? expandHome(explicit, home) : join(home, expandHome(explicit, home))]
  }
  const out: string[] = []
  const add = (p: string) => {
    if (p && !out.includes(p)) out.push(p)
  }
  const agentDir = env.STEP_CODING_AGENT_DIR?.trim()
  if (agentDir) add(join(expandHome(agentDir, home), 'auth.json'))
  const configDir = env.STEPCODE_CONFIG_DIR?.trim()
  if (configDir) add(join(expandHome(configDir, home), 'auth.json'))
  add(join(home, '.stepcode', 'auth.json'))
  add(join(home, '.stepcode', 'agent', 'auth.json'))
  return out
}

export function buildUsageEndpoint(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      return null
    }
    if (url.username || url.password || url.search || url.hash) return null
    const path = url.pathname.replace(/\/+$/, '')
    url.pathname = path.endsWith('/v1') ? `${path}/usage` : `${path}/v1/usage`
    return url.toString()
  } catch {
    return null
  }
}

export function regionLabel(profile: string, region: RegionSetting): Region {
  if (region === 'cn') return 'CN'
  if (region === 'oversea') return 'Global'
  return profile === 'step_plan_oversea' ? 'Global' : 'CN'
}


function resolveBaseUrl(profile: string, region: RegionSetting, env: EnvLike): string {
  if (region === 'cn') return env.STEPCODE_STEP_PLAN_API_URL?.trim() || DEFAULT_CN_BASE
  if (region === 'oversea') return env.STEPCODE_STEP_PLAN_API_OVERSEA_URL?.trim() || DEFAULT_OVERSEA_BASE
  if (profile === 'step_plan_oversea') {
    return env.STEPCODE_STEP_PLAN_API_OVERSEA_URL?.trim() || DEFAULT_OVERSEA_BASE
  }
  return env.STEPCODE_STEP_PLAN_API_URL?.trim() || DEFAULT_CN_BASE
}

export function resolveCredential(options: {
  manualToken?: string | null
  authFilePath?: string
  region?: RegionSetting
  env?: EnvLike
  homeDir?: string
}): Credential {
  const env = options.env ?? process.env
  const region = options.region ?? 'auto'
  const manual = options.manualToken?.trim()
  if (manual) {
    const profile = region === 'oversea' ? 'step_plan_oversea' : 'step_plan'
    const base = resolveBaseUrl(profile, region, env)
    const endpoint = buildUsageEndpoint(base)
    if (!endpoint) {
      return { ok: false, reason: '套餐查询地址无效', sourceLabel: '手动设置的 Token', profile, region: regionLabel(profile, region), source: 'manual' }
    }
    return {
      ok: true,
      token: manual,
      endpoint,
      source: 'manual',
      sourceLabel: '手动设置的 Token',
      profile,
      region: regionLabel(profile, region),
      uid: null
    }
  }

  const paths = authCandidatePaths({ authFilePath: options.authFilePath, env, homeDir: options.homeDir })
  const defaultLabel = paths.map((p) => shortenHome(p, options.homeDir)).join(' 或 ')
  let lastReason: string | null = null

  for (const filePath of paths) {
    if (!existsSync(filePath)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    } catch {
      lastReason = `无法解析 ${shortenHome(filePath, options.homeDir)}`
      continue
    }
    const step = isRecord(parsed) && isRecord(parsed.step) ? parsed.step : null
    if (!step) {
      lastReason = `${shortenHome(filePath, options.homeDir)} 中缺少 step 登录信息`
      continue
    }
    const label = `StepCode 凭证（${shortenHome(filePath, options.homeDir)}）`
    if (step.type !== 'oauth' || typeof step.access !== 'string' || !step.access.trim()) {
      lastReason =
        step.type === 'api_key'
          ? '当前 StepCode 登录为按量 API Key（非 Plan 套餐），请在终端运行 step login 并选择 Step Plan 登录'
          : `${shortenHome(filePath, options.homeDir)} 中没有 OAuth 登录凭证`
      continue
    }
    const profile = typeof step.profile === 'string' && step.profile.trim() ? step.profile.trim() : 'step_plan'
    if (profile !== 'step_plan' && profile !== 'step_plan_oversea') {
      lastReason = `当前 StepCode Profile（${profile}）不是 Plan 套餐登录，请用 step login 登录 Plan 套餐`
      return { ok: false, reason: lastReason, sourceLabel: label, profile, region: profile.includes('oversea') ? 'Global' : 'CN', source: 'stepcode' }
    }
    const endpoint = buildUsageEndpoint(resolveBaseUrl(profile, region, env))
    if (!endpoint) {
      lastReason = '套餐查询地址无效'
      return { ok: false, reason: lastReason, sourceLabel: label, profile, region: regionLabel(profile, region), source: 'stepcode' }
    }
    const uid = typeof step.uid === 'string' && /^\d{1,19}$/.test(step.uid) ? step.uid : null
    return {
      ok: true,
      token: step.access.trim(),
      endpoint,
      source: 'stepcode',
      sourceLabel: label,
      profile,
      region: regionLabel(profile, region),
      uid
    }
  }

  return {
    ok: false,
    reason: lastReason ?? '未找到 StepCode Plan 登录凭证（可先在终端执行 step login，或在下方手动填写 Token）',
    sourceLabel: defaultLabel ? shortenHome(paths[0], options.homeDir) : '未找到凭证',
    profile: null,
    region: null,
    source: null
  }
}
