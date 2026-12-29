import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { fetchPlanUsage, type FetchUsageResult } from './api'
import { collectExtraQuotas, type CollectExtraQuotasResult } from './collectors'
import { resolveCredential, type Credential } from './credentials'
import { consoleUrlFor } from './format'
import { formatClock } from './format'
import {
  buildStatusBar,
  crossedSnapshotBoundary,
  minRemainingPercent,
  summarizeSnapshot
} from './quota'
import {
  applyLabelOverrides,
  crossedPoolsBoundary,
  parsePoolLabelOverrides
} from './pools'
import {
  DEFAULT_SETTINGS,
  type EditableSettingKey,
  type ExtraPoolQuota,
  type ExtraPoolsStatus,
  type ExtraPoolsView,
  type PlanUsageSnapshot,
  type PluginSettings,
  type StatusView
} from './types'

const STATUS_ITEM_ID = 'quota'
const PANEL_ID = 'stepfun-quota'
const MANUAL_TOKEN_SECRET = 'manualToken'
const CACHE_KEY = 'cache:v1'
const TICK_MS = 15_000
const MIN_AUTO_INTERVAL_MS = 15_000
const BACKOFF_MS = 60_000
const OPEN_PANEL_DISABLED_ENV = 'STEPFUN_PLUGIN_DISABLE_OPEN_PANEL'
const CLI_TIMEOUT_MS = 6_000

type NodeGlobals = {
  process?: {
    platform?: string
    env?: Record<string, string | undefined>
    resourcesPath?: string
  }
}

type StoredCache = {
  snapshot: PlanUsageSnapshot
  fetchedAt: number
  credentialFp: string
}

let api: OrcaWorkerApi | null = null
let stopped = false
let tickTimer: ReturnType<typeof setInterval> | null = null

let settings: PluginSettings = { ...DEFAULT_SETTINGS }
let manualToken: string | null = null
let snapshot: PlanUsageSnapshot | null = null
let fetchedAt: number | null = null
let extraPools: ExtraPoolQuota[] = []
let poolsStatus: ExtraPoolsStatus = 'idle'
let poolsUpdatedAt: number | null = null
let poolsError: string | null = null
let poolsSourceLabel = ''
let lastAttemptAt: number | null = null
let nextRefreshAt: number | null = null
let cooldownUntil = 0
let error: string | null = null
let needsLogin = false
let loading = false
let pendingRefresh: Promise<StatusView> | null = null
let credentialEpoch = 0
let lastCredentialFp: string | null = null
let lowQuotaAlerted = false
let cachedCli: string | null = null
let cachedPluginKey: string | null = null

function nodeProcess() {
  return (globalThis as unknown as NodeGlobals).process
}

function log(message: string): void {
  try {
    api?.log(message)
  } catch {
    // Logging must never break the monitor.
  }
}

function errorMessage(errorValue: unknown): string {
  return errorValue instanceof Error ? errorValue.message : String(errorValue)
}

function unrefTimer(timer: ReturnType<typeof setInterval>): void {
  if (timer && typeof timer === 'object' && 'unref' in timer) {
    ;(timer as { unref: () => void }).unref()
  }
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN
  if (Number.isNaN(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function normalizeSettings(raw: Record<string, unknown>): PluginSettings {
  const metric = raw.statusBarMetric
  const region = raw.region
  return {
    refreshIntervalMinutes: Math.round(clamp(raw.refreshIntervalMinutes, 1, 120, DEFAULT_SETTINGS.refreshIntervalMinutes)),
    statusBarMetric:
      metric === 'remainingPercent' || metric === 'usedPercent' || metric === 'remainingQuota'
        ? metric
        : DEFAULT_SETTINGS.statusBarMetric,
    warnRemainingPercent: clamp(raw.warnRemainingPercent, 1, 90, DEFAULT_SETTINGS.warnRemainingPercent),
    dangerRemainingPercent: clamp(raw.dangerRemainingPercent, 0, 50, DEFAULT_SETTINGS.dangerRemainingPercent),
    region: region === 'auto' || region === 'cn' || region === 'oversea' ? region : DEFAULT_SETTINGS.region,
    authFilePath: typeof raw.authFilePath === 'string' ? raw.authFilePath.trim().slice(0, 512) : '',
    notifyOnLowQuota: typeof raw.notifyOnLowQuota === 'boolean' ? raw.notifyOnLowQuota : DEFAULT_SETTINGS.notifyOnLowQuota,
    showPoolsInStatusBar:
      typeof raw.showPoolsInStatusBar === 'boolean' ? raw.showPoolsInStatusBar : DEFAULT_SETTINGS.showPoolsInStatusBar,
    maxPoolsInStatusBar: Math.round(clamp(raw.maxPoolsInStatusBar, 1, 6, DEFAULT_SETTINGS.maxPoolsInStatusBar)),
    poolLabelsJson: typeof raw.poolLabelsJson === 'string' ? raw.poolLabelsJson.slice(0, 4096) : '',
    sessionFilePath: typeof raw.sessionFilePath === 'string' ? raw.sessionFilePath.trim().slice(0, 512) : ''
  }
}

function validateSettingUpdate(key: EditableSettingKey, value: number | string | boolean): number | string | boolean {
  switch (key) {
    case 'refreshIntervalMinutes':
      if (typeof value !== 'number') throw new Error('刷新间隔必须是数字')
      return Math.round(clamp(value, 1, 120, DEFAULT_SETTINGS.refreshIntervalMinutes))
    case 'statusBarMetric':
      if (value !== 'remainingPercent' && value !== 'usedPercent' && value !== 'remainingQuota') throw new Error('不支持的底栏显示方式')
      return value
    case 'warnRemainingPercent':
      if (typeof value !== 'number') throw new Error('告警阈值必须是数字')
      return clamp(value, 1, 90, DEFAULT_SETTINGS.warnRemainingPercent)
    case 'dangerRemainingPercent':
      if (typeof value !== 'number') throw new Error('严重告警阈值必须是数字')
      return clamp(value, 0, 50, DEFAULT_SETTINGS.dangerRemainingPercent)
    case 'region':
      if (value !== 'auto' && value !== 'cn' && value !== 'oversea') throw new Error('不支持的区域设置')
      return value
    case 'authFilePath':
      if (typeof value !== 'string') throw new Error('凭证路径必须是字符串')
      return value.trim().slice(0, 512)
    case 'notifyOnLowQuota':
      if (typeof value !== 'boolean') throw new Error('通知开关必须是布尔值')
      return value
    case 'showPoolsInStatusBar':
      if (typeof value !== 'boolean') throw new Error('底栏模型池开关必须是布尔值')
      return value
    case 'maxPoolsInStatusBar':
      if (typeof value !== 'number') throw new Error('底栏模型池数量上限必须是数字')
      return Math.round(clamp(value, 1, 6, DEFAULT_SETTINGS.maxPoolsInStatusBar))
    case 'poolLabelsJson':
      if (typeof value !== 'string') throw new Error('模型池简称配置必须是字符串')
      if (value.trim().length > 4096) throw new Error('模型池简称配置过长')
      if (parsePoolLabelOverrides(value).error) throw new Error(parsePoolLabelOverrides(value).error!)
      return value.trim()
    case 'sessionFilePath':
      if (typeof value !== 'string') throw new Error('会话文件路径必须是字符串')
      return value.trim().slice(0, 512)
  }
}

function currentCredential(): Credential {
  return resolveCredential({
    manualToken,
    authFilePath: settings.authFilePath,
    region: settings.region
  })
}

function credentialFingerprint(cred: Extract<Credential, { ok: true }>): string {
  return createHash('sha256').update(`${cred.endpoint}\n${cred.token}`).digest('hex')
}

function computeAuthView(cred: Credential, allowCachedToken = true): StatusView['auth'] {
  if (cred.ok) {
    return {
      available: true,
      source: cred.source,
      label: cred.sourceLabel,
      profile: cred.profile,
      region: cred.region,
      reason: null
    }
  }
  if (allowCachedToken && cred.source === null) {
    return { available: false, source: null, label: cred.sourceLabel, profile: null, region: null, reason: cred.reason }
  }
  return {
    available: false,
    source: cred.source,
    label: cred.sourceLabel,
    profile: cred.profile,
    region: cred.region,
    reason: cred.reason
  }
}

function currentAuthView(): StatusView['auth'] {
  return computeAuthView(currentCredential())
}

function computeState(): StatusView['state'] {
  if (!currentCredential().ok && !snapshot) return 'unconfigured'
  if (loading) return 'loading'
  if (error && snapshot) return 'stale'
  if (error) return 'error'
  if (snapshot) return 'ready'
  return 'idle'
}

function currentPoolsView(): ExtraPoolsView {
  return {
    status: poolsStatus,
    pools: extraPools,
    updatedAt: poolsUpdatedAt,
    error: poolsError,
    sourceLabel: poolsSourceLabel
  }
}

export function statusView(): StatusView {
  const auth = currentAuthView()
  const barPools = poolsStatus === 'ready' ? extraPools : []
  const bar = buildStatusBar({
    snapshot,
    loading,
    error,
    needsLogin,
    authAvailable: auth.available,
    settings,
    extraPools: barPools
  })
  return {
    state: computeState(),
    auth,
    snapshot,
    fetchedAt,
    lastAttemptAt,
    nextRefreshAt,
    error,
    needsLogin,
    settings: { ...settings },
    statusBarText: bar.text,
    extra: currentPoolsView()
  }
}

async function publish(): Promise<void> {
  if (!api || stopped) return
  const view = statusView()
  if (api.host.has('statusBar.update')) {
    const bar = buildStatusBar({
      snapshot: view.snapshot,
      loading: loading,
      error,
      needsLogin,
      authAvailable: view.auth.available,
      settings,
      extraPools: poolsStatus === 'ready' ? extraPools : []
    })
    try {
      await api.host.call('statusBar.update', {
        id: STATUS_ITEM_ID,
        text: bar.text,
        icon: bar.icon,
        tone: bar.tone,
        tooltip: bar.tooltip
      })
    } catch (err) {
      log(`statusBar.update failed: ${errorMessage(err)}`)
    }
  }
  try {
    api.panels.post('status.changed', view)
  } catch (err) {
    log(`panels.post failed: ${errorMessage(err)}`)
  }
}

async function loadSettings(): Promise<void> {
  if (!api) return
  try {
    const raw = await api.settings.get()
    settings = normalizeSettings(raw as Record<string, unknown>)
  } catch (err) {
    log(`settings.get failed: ${errorMessage(err)}`)
  }
}

async function persistCache(credFp: string, snap: PlanUsageSnapshot, at: number): Promise<void> {
  if (!api) return
  try {
    const payload: StoredCache = { snapshot: snap, fetchedAt: at, credentialFp: credFp }
    await api.storage.set(CACHE_KEY, payload as unknown as JsonValue)
  } catch (err) {
    log(`storage.set failed: ${errorMessage(err)}`)
  }
}

async function clearPersistedCache(): Promise<void> {
  if (!api) return
  try {
    await api.storage.delete(CACHE_KEY)
  } catch {
    // Best effort.
  }
}

async function restoreCache(): Promise<void> {
  if (!api) return
  try {
    const raw = await api.storage.get(CACHE_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    const entry = raw as Record<string, unknown>
    const cred = currentCredential()
    if (!cred.ok || typeof entry.credentialFp !== 'string' || entry.credentialFp !== credentialFingerprint(cred)) return
    if (!entry.snapshot || typeof entry.snapshot !== 'object') return
    snapshot = entry.snapshot as PlanUsageSnapshot
    fetchedAt = typeof entry.fetchedAt === 'number' ? entry.fetchedAt : null
  } catch (err) {
    log(`cache restore skipped: ${errorMessage(err)}`)
  }
}

async function maybeNotifyLowQuota(): Promise<void> {
  if (!api || !snapshot || !settings.notifyOnLowQuota) return
  if (!api.grantedCapabilities.includes('notifications:show')) return
  const remaining = minRemainingPercent(snapshot)
  if (remaining == null) return
  if (remaining > settings.warnRemainingPercent) {
    lowQuotaAlerted = false
    return
  }
  if (lowQuotaAlerted) return
  lowQuotaAlerted = true
  try {
    await api.host.call('notifications.show', {
      title: 'StepFun Plan 额度不足',
      body: `${summarizeSnapshot(snapshot)}（告警阈值 ${settings.warnRemainingPercent}%）`
    })
  } catch (err) {
    log(`notification failed: ${errorMessage(err)}`)
  }
}

function applyFetchResult(result: FetchUsageResult, credFp: string, now: number): void {
  if (result.ok) {
    snapshot = result.snapshot
    fetchedAt = now
    error = null
    needsLogin = false
    nextRefreshAt = now + settings.refreshIntervalMinutes * 60_000
    void persistCache(credFp, result.snapshot, now)
    void maybeNotifyLowQuota()
    return
  }
  error = result.error
  if (result.needsLogin) {
    needsLogin = true
    snapshot = null
    fetchedAt = null
    void clearPersistedCache()
  }
  const backoff = result.retryAfterMs ?? BACKOFF_MS
  cooldownUntil = now + backoff
  nextRefreshAt = cooldownUntil
}

function applyPoolsOutcome(outcome: CollectExtraQuotasResult, labelError: string | null, now: number): void {
  const { overrides } = parsePoolLabelOverrides(settings.poolLabelsJson)
  const warnings = labelError ? [labelError, ...outcome.warnings] : outcome.warnings
  if (outcome.anySucceeded) {
    extraPools = applyLabelOverrides(outcome.pools, overrides)
    poolsUpdatedAt = now
    poolsStatus = 'ready'
    poolsError = warnings.length ? warnings.join('；') : null
    poolsSourceLabel = outcome.sourceLabel || 'StepCode 控制台会话'
  } else {
    poolsStatus = extraPools.length ? 'stale' : 'unavailable'
    poolsError = warnings.join('；') || '专属模型池额度查询失败'
  }
}

function resetExtraPools(): void {
  extraPools = []
  poolsStatus = 'idle'
  poolsUpdatedAt = null
  poolsError = null
  poolsSourceLabel = ''
}

async function performRefresh(): Promise<StatusView> {
  if (!api || stopped) return statusView()
  const startEpoch = credentialEpoch
  loading = true
  if (!extraPools.length) poolsStatus = 'loading'
  await publish()
  try {
    await loadSettings()
    const cred = currentCredential()
    lastAttemptAt = Date.now()
    if (!cred.ok) {
      needsLogin = false
      error = cred.reason
      snapshot = null
      fetchedAt = null
      nextRefreshAt = Date.now() + Math.max(MIN_AUTO_INTERVAL_MS, settings.refreshIntervalMinutes * 60_000)
    } else {
      const credFp = credentialFingerprint(cred)
      if (lastCredentialFp && lastCredentialFp !== credFp) {
        snapshot = null
        fetchedAt = null
        lowQuotaAlerted = false
      }
      lastCredentialFp = credFp
      const { overrides, error: labelError } = parsePoolLabelOverrides(settings.poolLabelsJson)
      // Main plan quota and extra model pools run in parallel and fail independently.
      const [mainSettled, poolsSettled] = await Promise.allSettled([
        fetchPlanUsage({ endpoint: cred.endpoint, token: cred.token, uid: cred.uid }),
        collectExtraQuotas({
          sessionFilePath: settings.sessionFilePath || undefined,
          authFilePath: settings.authFilePath || undefined,
          labelOverrides: overrides,
          fetchImpl: (input, init) => globalThis.fetch(input, init),
          timeoutMs: 12_000
        })
      ])
      if (credentialEpoch === startEpoch && !stopped) {
        const now = Date.now()
        if (mainSettled.status === 'fulfilled') {
          applyFetchResult(mainSettled.value, credFp, now)
        } else {
          error = errorMessage(mainSettled.reason)
          cooldownUntil = now + BACKOFF_MS
          nextRefreshAt = cooldownUntil
        }
        if (poolsSettled.status === 'fulfilled') {
          applyPoolsOutcome(poolsSettled.value, labelError, now)
        } else {
          applyPoolsOutcome(
            { pools: [], warnings: [errorMessage(poolsSettled.reason)], anySucceeded: false, sourceLabel: '' },
            labelError,
            now
          )
        }
      }
    }
  } catch (err) {
    error = errorMessage(err)
    nextRefreshAt = Date.now() + BACKOFF_MS
  } finally {
    loading = false
    await publish()
  }
  return statusView()
}

function refresh(force = false): Promise<StatusView> {
  if (pendingRefresh) {
    if (force) return pendingRefresh.then(() => refresh(true))
    return pendingRefresh
  }
  if (!force && Date.now() < cooldownUntil) {
    return Promise.resolve(statusView())
  }
  const run = performRefresh().finally(() => {
    pendingRefresh = null
  })
  pendingRefresh = run
  return run
}

async function tick(): Promise<void> {
  if (stopped || pendingRefresh || loading) return
  const now = Date.now()
  if (now < cooldownUntil) return
  const boundaryCrossed =
    (snapshot ? crossedSnapshotBoundary(snapshot, fetchedAt ?? 0, now) : false) ||
    crossedPoolsBoundary(extraPools, poolsUpdatedAt ?? 0, now)
  const intervalDue = nextRefreshAt != null && now >= nextRefreshAt
  if (!snapshot && !needsLogin && lastAttemptAt == null) {
    await refresh(false)
    return
  }
  if (boundaryCrossed || intervalDue) {
    if (boundaryCrossed) cooldownUntil = 0
    await refresh(boundaryCrossed)
  }
}

function joinPath(...parts: string[]): string {
  const sep = nodeProcess()?.platform === 'win32' ? '\\' : '/'
  return parts.reduce((acc, part, index) => {
    if (index === 0) return part.replace(/[\\/]+$/, '')
    return `${acc}${sep}${part.replace(/^[\\/]+|[\\/]+$/g, '')}`
  }, '')
}

function cliCandidates(): string[] {
  const proc = nodeProcess()
  const env = proc?.env ?? {}
  const platform = proc?.platform ?? ''
  const candidates: string[] = []
  const add = (value: string | undefined | null) => {
    if (value && !candidates.includes(value)) candidates.push(value)
  }
  if (platform === 'win32') {
    if (proc?.resourcesPath) add(joinPath(proc.resourcesPath, 'bin', 'orca.exe'))
    if (env.LOCALAPPDATA) add(joinPath(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    if (env.ProgramFiles) add(joinPath(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe'))
    for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
      const trimmed = dir.trim()
      if (trimmed && /resources[\\/]bin$/i.test(trimmed)) add(joinPath(trimmed, 'orca.exe'))
    }
    add('orca.exe')
  } else if (platform === 'darwin') {
    add('orca')
    add('/Applications/Orca.app/Contents/Resources/bin/orca')
  } else {
    add('orca')
  }
  return candidates
}

function runCli(file: string, args: string[]): Promise<{ ok: boolean; stdout: string; spawnFailed: boolean; error: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { timeout: CLI_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const spawnFailed = (err as Error & { code?: string | number | null }).code === 'ENOENT'
            resolve({ ok: false, stdout: stdout ?? '', spawnFailed, error: (stderr && stderr.trim()) || err.message })
            return
          }
          resolve({ ok: true, stdout: stdout ?? '', spawnFailed: false, error: '' })
        }
      )
    } catch (err) {
      resolve({ ok: false, stdout: '', spawnFailed: true, error: errorMessage(err) })
    }
  })
}

function extractPluginKey(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    const result = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).result : null
    const plugins =
      result && typeof result === 'object' && Array.isArray((result as Record<string, unknown>).plugins)
        ? ((result as Record<string, unknown>).plugins as unknown[])
        : []
    const matching = plugins.filter((p): p is Record<string, unknown> => {
      if (!p || typeof p !== 'object' || !Array.isArray((p as Record<string, unknown>).panels)) return false
      return ((p as Record<string, unknown>).panels as unknown[]).some(
        (panel) => panel && typeof panel === 'object' && (panel as Record<string, unknown>).id === PANEL_ID
      )
    })
    const chosen = matching.find((p) => p.status === 'running' || p.status === 'idle') ?? matching[0]
    return chosen && typeof chosen.pluginKey === 'string' ? chosen.pluginKey : null
  } catch {
    return null
  }
}

async function openPluginPanel(): Promise<boolean> {
  if (nodeProcess()?.env?.[OPEN_PANEL_DISABLED_ENV] === '1') return true
  if (cachedCli && cachedPluginKey) {
    const opened = await runCli(cachedCli, ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID])
    if (opened.ok) return true
    cachedPluginKey = null
  }
  for (const cli of cliCandidates()) {
    const listed = await runCli(cli, ['plugin', 'list', '--json'])
    if (listed.spawnFailed || !listed.ok) continue
    const key = extractPluginKey(listed.stdout)
    if (!key) continue
    const opened = await runCli(cli, ['plugin', 'open', key, '--panel', PANEL_ID])
    if (opened.ok) {
      cachedCli = cli
      cachedPluginKey = key
      return true
    }
  }
  return false
}

function registerHandlers(orca: OrcaWorkerApi): void {
  orca.panels.handle('status.get', () => statusView())
  orca.panels.handle('quota.refresh', async (input) => refresh(input?.force ?? true))
  orca.panels.handle('token.set', async ({ token }) => {
    if (!api) throw new Error('worker 未就绪')
    const trimmed = token.trim()
    if (trimmed.length < 8 || /\s/.test(trimmed)) throw new Error('Token 格式不正确（过短或包含空白字符）')
    await api.secrets.set(MANUAL_TOKEN_SECRET, trimmed)
    manualToken = trimmed
    credentialEpoch++
    cooldownUntil = 0
    lastCredentialFp = null
    lowQuotaAlerted = false
    needsLogin = false
    error = null
    return refresh(true)
  })
  orca.panels.handle('token.clear', async () => {
    if (!api) throw new Error('worker 未就绪')
    await api.secrets.delete(MANUAL_TOKEN_SECRET)
    manualToken = null
    credentialEpoch++
    snapshot = null
    fetchedAt = null
    cooldownUntil = 0
    lastCredentialFp = null
    lowQuotaAlerted = false
    needsLogin = false
    error = null
    await clearPersistedCache()
    return refresh(true)
  })
  orca.panels.handle('settings.update', async ({ key, value }) => {
    if (!api) throw new Error('worker 未就绪')
    const checked = validateSettingUpdate(key, value)
    await api.settings.set(key, checked as JsonValue)
    settings = { ...settings, [key]: checked }
    if (key === 'region' || key === 'authFilePath' || key === 'sessionFilePath') credentialEpoch++
    if (
      key === 'region' ||
      key === 'authFilePath' ||
      key === 'sessionFilePath' ||
      key === 'statusBarMetric' ||
      key === 'warnRemainingPercent' ||
      key === 'dangerRemainingPercent' ||
      key === 'showPoolsInStatusBar' ||
      key === 'maxPoolsInStatusBar' ||
      key === 'poolLabelsJson'
    ) {
      cooldownUntil = 0
    }
    if (key === 'sessionFilePath') resetExtraPools()
    if (key === 'poolLabelsJson' && typeof checked === 'string') {
      const { overrides } = parsePoolLabelOverrides(checked)
      extraPools = applyLabelOverrides(extraPools, overrides)
    }
    await publish()
    if (key === 'region' || key === 'authFilePath' || key === 'sessionFilePath') return refresh(true)
    return statusView()
  })
}

function registerCommands(orca: OrcaWorkerApi): void {
  orca.commands.register('stepfun.openPanel', async () => {
    const ok = await openPluginPanel()
    return ok ? '已打开 StepFun Plan 额度面板' : '未能自动打开面板，请在右侧边栏手动打开 StepFun Plan'
  })
  orca.commands.register('stepfun.refresh', async () => {
    const view = await refresh(true)
    return view.snapshot && !view.error ? summarizeSnapshot(view.snapshot) : (view.error ?? view.statusBarText)
  })
  orca.commands.register('stepfun.status', async () => {
    const view = statusView()
    if (view.snapshot) {
      return `${summarizeSnapshot(view.snapshot)} · 更新于 ${formatClock(view.fetchedAt)}${view.error ? ` · ${view.error}` : ''}`
    }
    return view.error ?? view.statusBarText
  })
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  api = orca
  stopped = false
  settings = { ...DEFAULT_SETTINGS }
  manualToken = null
  snapshot = null
  fetchedAt = null
  resetExtraPools()
  lastAttemptAt = null
  nextRefreshAt = null
  cooldownUntil = 0
  error = null
  needsLogin = false
  loading = false
  pendingRefresh = null
  lastCredentialFp = null
  lowQuotaAlerted = false
  cachedCli = null
  cachedPluginKey = null

  registerHandlers(orca)
  registerCommands(orca)

  try {
    orca.settings.onDidChange(() => {
      void (async () => {
        await loadSettings()
        cooldownUntil = 0
        await publish()
      })().catch((err) => log(`settings change failed: ${errorMessage(err)}`))
    })
  } catch (err) {
    log(`settings.onDidChange unavailable: ${errorMessage(err)}`)
  }

  try {
    await loadSettings()
    try {
      manualToken = await orca.secrets.get(MANUAL_TOKEN_SECRET)
    } catch (err) {
      log(`secrets.get failed: ${errorMessage(err)}`)
    }
    await restoreCache()
    await publish()
    void refresh(false).catch((err) => log(`initial refresh failed: ${errorMessage(err)}`))
  } catch (err) {
    log(`worker init failed: ${errorMessage(err)}`)
  }

  tickTimer = setInterval(() => {
    void tick().catch((err) => log(`tick failed: ${errorMessage(err)}`))
  }, TICK_MS)
  unrefTimer(tickTimer)
}

export async function deactivate(): Promise<void> {
  stopped = true
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  if (pendingRefresh) await pendingRefresh.catch(() => undefined)
}
