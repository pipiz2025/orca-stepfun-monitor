import {
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  Heading,
  Input,
  KeyValue,
  Link,
  Row,
  Select,
  Separator,
  Spinner,
  Stack,
  Switch,
  Text,
  atom,
  plugin,
  read,
  set,
  shell,
  type PanelContext
} from 'orca'
import { consoleUrlFor, formatBigIntGrouped, formatCompactBigInt, formatCountdown, formatDateTime, formatPercent, formatTimeHMS } from './format'
import { poolWindowLabel } from './pools'
import {
  bucketLabel,
  bucketPercentages,
  minRemainingPercent,
  primaryBucket,
  windowLabel,
  windowPercentages
} from './quota'
import {
  DEFAULT_SETTINGS,
  type CreditBucket,
  type EditableSettingKey,
  type ExtraPoolQuota,
  type QuotaWindow,
  type PluginSettings,
  type StatusView
} from './types'

const status = atom<StatusView | null>(null)
const tokenDraft = atom('')
const busy = atom(false)
const actionError = atom<string | null>(null)
const clock = atom(Date.now())

function errorText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

function applyView(view: StatusView): void {
  set(status, view)
}

function runRefresh(force = true): void {
  if (read(busy)) return
  set(busy, true)
  set(actionError, null)
  plugin
    .request('quota.refresh', { force })
    .then(applyView)
    .catch((err: unknown) => set(actionError, errorText(err)))
    .finally(() => set(busy, false))
}

function updateSetting(key: EditableSettingKey, value: number | string | boolean): void {
  set(actionError, null)
  plugin
    .request('settings.update', { key, value })
    .then(applyView)
    .catch((err: unknown) => set(actionError, errorText(err)))
}

function saveManualToken(): void {
  const token = read(tokenDraft).trim()
  if (!token || read(busy)) return
  set(busy, true)
  set(actionError, null)
  plugin
    .request('token.set', { token })
    .then((view) => {
      applyView(view)
      if (!view.needsLogin && !view.error) set(tokenDraft, '')
    })
    .catch((err: unknown) => set(actionError, errorText(err)))
    .finally(() => set(busy, false))
}

function clearManualToken(): void {
  if (read(busy)) return
  set(busy, true)
  set(actionError, null)
  plugin
    .request('token.clear')
    .then((view) => {
      applyView(view)
      set(tokenDraft, '')
    })
    .catch((err: unknown) => set(actionError, errorText(err)))
    .finally(() => set(busy, false))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('status.changed', (view) => {
      applyView(view)
    })
  )
  plugin
    .request('status.get')
    .then(applyView)
    .catch((err: unknown) => set(actionError, errorText(err)))
  const timer = setInterval(() => {
    set(clock, Date.now())
  }, 15_000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

function remainingTone(remaining: number | null, settings: PluginSettings, allowed = true): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (!allowed) return 'danger'
  if (remaining == null) return 'accent'
  if (remaining <= settings.dangerRemainingPercent) return 'danger'
  if (remaining <= settings.warnRemainingPercent) return 'warning'
  return 'accent'
}

function MeterBar({ percent, tone }: { percent: number | null; tone: 'accent' | 'success' | 'warning' | 'danger' }) {
  const width = percent == null ? 0 : Math.round(Math.min(100, Math.max(0, percent)))
  return (
    <Box background="muted" radius="full" height={6}>
      {width > 0 ? <Box background={tone} radius="full" height={6} width={`${width}%`} /> : null}
    </Box>
  )
}

function QuotaWindowCard({ window: w, settings, now }: { window: QuotaWindow; settings: PluginSettings; now: number }) {
  const p = windowPercentages(w)
  const tone = remainingTone(p.remaining, settings)
  return (
    <Box background="card" border radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text weight="medium">{windowLabel(w.id)}</Text>
          <Badge tone={tone === 'neutral' ? 'accent' : tone}>{p.remaining == null ? '不限量' : `余 ${formatPercent(p.remaining)}`}</Badge>
        </Row>
        <MeterBar percent={p.used} tone={tone} />
        <Row justify="between">
          <Text size="xs" muted>
            已用 {p.used == null ? '--' : formatPercent(p.used)} · 剩余 {formatPercent(p.remaining)}
          </Text>
          <Text size="xs" muted>
            {w.resets_at_ms ? `${formatCountdown(w.resets_at_ms, now)}重置` : '重置时间未知'}
          </Text>
        </Row>
        {w.resets_at_ms ? (
          <Text size="xs" muted>
            重置时刻 {formatDateTime(w.resets_at_ms)}
          </Text>
        ) : null}
      </Stack>
    </Box>
  )
}

function CreditBucketCard({ bucket, settings, highlight }: { bucket: CreditBucket; settings: PluginSettings; highlight: boolean }) {
  const p = bucketPercentages(bucket)
  const tone = remainingTone(p.remaining, settings)
  const usedAmount = bucket.unsupported ? null : formatCompactBigInt(BigInt(bucket.total) - BigInt(bucket.remaining))
  return (
    <Box background="card" border radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Text weight="medium">{bucketLabel(bucket)}</Text>
            {highlight ? <Badge tone="accent">主额度</Badge> : null}
          </Row>
          <Badge tone={tone}>{p.remaining == null ? '统计中' : `余 ${formatPercent(p.remaining)}`}</Badge>
        </Row>
        <MeterBar percent={p.used} tone={tone} />
        {bucket.unsupported ? (
          <Text size="xs" tone="warning">
            服务端返回了插件暂未识别的额度类型（{bucket.type}），剩余 {formatPercent(p.remaining)}
          </Text>
        ) : (
          <>
            <Row justify="between">
              <Text size="xs" muted>
                剩余 {formatCompactBigInt(bucket.remaining)}（{formatBigIntGrouped(bucket.remaining)}）
              </Text>
              <Text size="xs" muted>
                共 {formatCompactBigInt(bucket.total)}
              </Text>
            </Row>
            <Text size="xs" muted>
              已用 {usedAmount} · 已用比例 {formatPercent(p.used)}
            </Text>
          </>
        )}
        {bucket.resets_at_ms ? <Text size="xs" muted>重置时间 {formatDateTime(bucket.resets_at_ms)}</Text> : null}
        {bucket.expires_at_ms ? <Text size="xs" muted>有效期至 {formatDateTime(bucket.expires_at_ms)}</Text> : null}
      </Stack>
    </Box>
  )
}

function ExtraPoolCard({ pool, settings, now }: { pool: ExtraPoolQuota; settings: PluginSettings; now: number }) {
  const tone = remainingTone(pool.remaining_percent, settings)
  const winLabel = poolWindowLabel(pool.window)
  const usedAmount = formatCompactBigInt(BigInt(pool.limit) - BigInt(pool.remaining))
  const shownModels = pool.models.slice(0, 4)
  return (
    <Box background="card" border radius="md" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center" wrap>
            <Text weight="medium">{pool.label}</Text>
            <Text size="xs" muted>{pool.kind === 'gift' ? '赠送额度' : '专属额度'}</Text>
            {winLabel ? <Badge tone="neutral">{winLabel}</Badge> : null}
          </Row>
          <Badge tone={tone}>{pool.remaining_percent == null ? '--' : `余 ${formatPercent(pool.remaining_percent)}`}</Badge>
        </Row>
        <MeterBar percent={pool.used_percent} tone={tone} />
        <Row justify="between" wrap>
          <Text size="xs" muted>
            剩余 {formatCompactBigInt(pool.remaining)}（{formatBigIntGrouped(pool.remaining)}）
          </Text>
          <Text size="xs" muted>{pool.kind === 'gift' ? '赠送总额' : '上限'} {formatCompactBigInt(pool.limit)}</Text>
        </Row>
        <Row justify="between" wrap>
          <Text size="xs" muted>
            已用 {usedAmount} · 已用 {formatPercent(pool.used_percent)}
          </Text>
          {pool.resets_at_ms ? (
            <Text size="xs" muted>{formatCountdown(pool.resets_at_ms, now)}重置</Text>
          ) : null}
        </Row>
        {pool.kind === 'gift' && pool.expires_at_ms ? (
          <Text size="xs" muted>有效期至 {formatDateTime(pool.expires_at_ms)}</Text>
        ) : null}
        {pool.kind === 'gift' && pool.description ? (
          <Text size="xs" muted>可用时间：{pool.description}</Text>
        ) : null}
        {pool.models.length > 0 ? (
          <Text size="xs" muted>
            适用模型：{shownModels.join('、')}{pool.models.length > shownModels.length ? ` 等 ${pool.models.length} 个` : ''}
          </Text>
        ) : null}
      </Stack>
    </Box>
  )
}

function ExtraPoolsSection({ view, now }: { view: StatusView; now: number }) {
  const extra = view.extra
  if (!extra) return null
  const hasPools = extra.pools.length > 0

  if (!hasPools && extra.status === 'loading') {
    return (
      <Box background="card" border radius="md" padding="sm">
        <Row gap="sm" align="center">
          <Spinner label="正在查询专属模型池" />
          <Text size="xs" muted>正在查询赠送与模型池额度…</Text>
        </Row>
      </Box>
    )
  }
  if (!hasPools && !extra.error) return null

  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text size="xs" weight="medium" muted>赠送与模型池额度</Text>
        {hasPools ? <Text size="xs" muted>共 {extra.pools.length} 项</Text> : null}
      </Row>
      {hasPools ? (
        <Stack gap="xs">
          {extra.pools.map((pool) => (
            <ExtraPoolCard key={pool.id} pool={pool} settings={view.settings} now={now} />
          ))}
        </Stack>
      ) : null}
      {extra.error ? (
        <Callout
          tone="warning"
          title={
            extra.status === 'stale' && hasPools
              ? '额度刷新失败，显示上次数据（不影响主套餐）'
              : hasPools
                ? '额度提示'
                : '赠送与模型池额度暂不可用（不影响主套餐额度）'
          }
        >
          {extra.error}
        </Callout>
      ) : null}
      {hasPools && extra.updatedAt ? (
        <Text size="xs" muted>额度更新于 {formatTimeHMS(extra.updatedAt)}</Text>
      ) : null}
    </Stack>
  )
}

function HeroSummary({ view, now }: { view: StatusView; now: number }) {
  const snap = view.snapshot
  if (!snap) return null
  const settings = view.settings

  if (snap.plan.state === 'unavailable' || snap.plan.family === 'none') {
    return (
      <Callout tone="warning" title="当前账号暂无 Plan 套餐额度">
        服务端未返回有效套餐订阅（{snap.plan.name ?? '未订阅 Plan'}）。请确认当前账号已购买 StepFun Plan，或在下方检查是否切到了其他账号的 Token。
      </Callout>
    )
  }

  if (snap.plan.family === 'token') {
    const bucket = primaryBucket(snap)
    const minRem = minRemainingPercent(snap)
    if (!bucket) {
      return (
        <Callout tone={snap.quota.state === 'partial' ? 'accent' : 'warning'} title={snap.quota.state === 'partial' ? '额度桶正在同步' : '暂无额度桶数据'}>
          套餐「{snap.plan.name ?? 'Token Plan'}」已识别，额度桶稍后刷新。也可点击上方「刷新」手动重试。
        </Callout>
      )
    }
    const p = bucketPercentages(bucket)
    const tone = remainingTone(minRem, settings, snap.quota.allowed)
    return (
      <Box background="card" border radius="md" padding="sm">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text muted size="sm">{snap.plan.name ?? 'Token 套餐'} · 剩余额度</Text>
            <Badge tone={tone}>{p.remaining == null ? '统计中' : `余 ${formatPercent(p.remaining)}`}</Badge>
          </Row>
          <Heading level={1}>{formatCompactBigInt(bucket.remaining)}</Heading>
          <MeterBar percent={p.used} tone={tone} />
          <Row justify="between">
            <Text size="xs" muted>总额度 {formatCompactBigInt(bucket.total)}（{formatBigIntGrouped(bucket.total)}）</Text>
            <Text size="xs" muted>已用 {formatPercent(p.used)}</Text>
          </Row>
          {!snap.quota.allowed && snap.quota.reason ? (
            <Text size="xs" tone="danger">当前额度受限：{snap.quota.reason}</Text>
          ) : null}
        </Stack>
      </Box>
    )
  }

  // coding
  return (
    <Stack gap="sm">
      <Box background="card" border radius="md" padding="sm">
        <Stack gap="xs">
          <Row justify="between" align="center">
            <Text weight="medium">{snap.plan.name ?? 'Coding 套餐'} · 窗口额度</Text>
            <Badge tone={snap.quota.allowed ? 'success' : 'danger'}>{snap.quota.allowed ? '可用' : '受限'}</Badge>
          </Row>
          <Text size="xs" muted>按 5 小时窗口与每周窗口双维度限流，底栏默认展示较低剩余比例。</Text>
        </Stack>
      </Box>
      <Stack gap="sm">
        {snap.quota.windows.map((w) => (
          <QuotaWindowCard key={w.id} window={w} settings={settings} now={now} />
        ))}
      </Stack>
    </Stack>
  )
}

function SettingsSection({ settings, auth }: { settings: PluginSettings; auth: StatusView['auth'] }) {
  const tokenValue = read(tokenDraft)
  const thresholds = Array.from(new Set([10, 15, 20, 25, 30, settings.warnRemainingPercent])).sort((a, b) => a - b)
  const dangerThresholds = Array.from(new Set([0, 5, 10, 15, settings.dangerRemainingPercent])).sort((a, b) => a - b)

  return (
    <Collapsible title="设置与凭证" description={`凭证：${auth.label} · 区域 ${auth.region ?? '-'}`} defaultOpen={false}>
      <Stack gap="sm">
        <Select
          label="刷新间隔"
          value={String(settings.refreshIntervalMinutes)}
          options={[
            { value: '1', label: '每 1 分钟' },
            { value: '2', label: '每 2 分钟' },
            { value: '5', label: '每 5 分钟' },
            { value: '10', label: '每 10 分钟' },
            { value: '30', label: '每 30 分钟' }
          ]}
          onChange={(value) => updateSetting('refreshIntervalMinutes', Number(value))}
        />
        <Select
          label="底栏显示方式"
          value={settings.statusBarMetric}
          options={[
            { value: 'remainingPercent', label: '剩余百分比（如 Step 余60%）' },
            { value: 'usedPercent', label: '已用百分比（如 Step 用40%）' },
            { value: 'remainingQuota', label: '剩余额度数值（如 Step 剩59.9亿，仅 Token 套餐）' }
          ]}
          onChange={(value) => updateSetting('statusBarMetric', value)}
        />
        <Select
          label="套餐区域"
          value={settings.region}
          options={[
            { value: 'auto', label: '跟随 StepCode 凭证（推荐）' },
            { value: 'cn', label: '国内站（platform.stepfun.com）' },
            { value: 'oversea', label: '海外站（platform.stepfun.ai）' }
          ]}
          onChange={(value) => updateSetting('region', value)}
        />
        <Row gap="sm">
          <Box grow width="50%">
            <Select
              label="告警阈值（剩余低于）"
              value={String(settings.warnRemainingPercent)}
              options={thresholds.map((n) => ({ value: String(n), label: `${n}%` }))}
              onChange={(value) => updateSetting('warnRemainingPercent', Number(value))}
            />
          </Box>
          <Box grow width="50%">
            <Select
              label="危险阈值（变红）"
              value={String(settings.dangerRemainingPercent)}
              options={dangerThresholds.map((n) => ({ value: String(n), label: `${n}%` }))}
              onChange={(value) => updateSetting('dangerRemainingPercent', Number(value))}
            />
          </Box>
        </Row>
        <Switch
          label="底栏同时显示专属模型池额度（如 DeepSeek）"
          checked={settings.showPoolsInStatusBar}
          onChange={(checked) => updateSetting('showPoolsInStatusBar', checked)}
        />
        <Switch
          label="低额度时发送桌面通知"
          checked={settings.notifyOnLowQuota}
          onChange={(checked) => updateSetting('notifyOnLowQuota', checked)}
        />
        <Separator />
        <Input
          label="手动 Token（可选，优先于 StepCode 凭证）"
          type="password"
          value={tokenValue}
          placeholder="粘贴 Step Plan OAuth Token"
          disabled={read(busy)}
          onChange={(value) => set(tokenDraft, value)}
          onSubmit={() => saveManualToken()}
        />
        <Row gap="sm" wrap>
          <Button size="sm" variant="solid" disabled={!tokenValue.trim() || read(busy)} onPress={saveManualToken}>
            保存并验证 Token
          </Button>
          {auth.source === 'manual' ? (
            <Button size="sm" variant="outline" disabled={read(busy)} onPress={clearManualToken}>
              清除手动 Token（恢复 StepCode 凭证）
            </Button>
          ) : null}
        </Row>
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const view = read(status)
  const isBusy = read(busy)
  const now = read(clock)
  const err = read(actionError)

  if (!view) {
    return (
      <Box padding="md">
        <Stack gap="sm">
          <Row gap="sm" align="center">
            <Spinner label="正在读取额度状态" />
            <Text muted>正在连接额度监控…</Text>
          </Row>
          {err ? <Callout tone="danger" title="加载失败">{err}</Callout> : null}
        </Stack>
      </Box>
    )
  }

  const consoleUrl = consoleUrlFor(view.auth.region)
  const snap = view.snapshot

  return (
    <Box padding="md" gap="sm">
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
            <Heading level={2}>StepFun Plan</Heading>
            {snap?.plan.name ? <Badge tone="accent">{snap.plan.name}</Badge> : null}
            {view.auth.region ? <Badge tone="neutral">{view.auth.region}</Badge> : null}
          </Row>
          <Row gap="xs">
            <Button size="sm" variant="outline" icon="refresh" disabled={isBusy} tooltip="立即刷新额度" onPress={() => runRefresh(true)}>
              {isBusy ? '刷新中…' : '刷新'}
            </Button>
            <Button size="sm" variant="ghost" tooltip="打开 StepFun Plan 控制台" onPress={() => void shell.openExternal(consoleUrl)}>
              控制台
            </Button>
          </Row>
        </Row>

        <Row justify="between" align="center" wrap>
          <Text size="xs" muted>
            底栏：{view.statusBarText}
          </Text>
          <Text size="xs" muted>
            {view.fetchedAt ? `更新于 ${formatTimeHMS(view.fetchedAt)}` : '尚未成功获取数据'}
          </Text>
        </Row>

        {err ? <Callout tone="danger" title="操作未完成">{err}</Callout> : null}

        {view.needsLogin ? (
          <Callout tone="danger" title="StepCode 登录凭证已失效">
            {view.error ?? '请重新运行 step login，或在下方「设置与凭证」中粘贴新的 Token。'}
          </Callout>
        ) : view.error ? (
          <Callout tone="warning" title={snap ? '刷新失败，显示上次结果' : '额度查询失败'}>{view.error}</Callout>
        ) : null}

        {!view.auth.available && !snap && !view.needsLogin ? (
          <Callout tone="warning" title="未找到 Step Plan 登录凭证">
            {view.auth.reason ?? '请先在终端运行 step login 登录 Step Plan，或在下方「设置与凭证」中手动粘贴 Token。'}
          </Callout>
        ) : null}

        {view.state === 'loading' && !snap ? (
          <Row gap="sm" align="center">
            <Spinner label="正在查询套餐额度" />
            <Text size="sm" muted>正在向 StepFun 查询套餐额度…</Text>
          </Row>
        ) : null}

        {snap ? <HeroSummary view={view} now={now} /> : null}

        <ExtraPoolsSection view={view} now={now} />

        {snap?.plan.family === 'token' && (snap.quota.credit_buckets?.length ?? 0) > 1 ? (
          <Stack gap="xs">
            <Text size="xs" weight="medium" muted>额度桶明细</Text>
            <Stack gap="xs">
              {(snap.quota.credit_buckets ?? []).map((b, idx) => (
                <CreditBucketCard key={`${b.type}-${idx}`} bucket={b} settings={view.settings} highlight={b === primaryBucket(snap)} />
              ))}
            </Stack>
          </Stack>
        ) : null}

        {snap ? (
          <Box background="card" border radius="md" padding="sm">
            <KeyValue
              label="套餐与来源信息"
              items={[
                { label: '套餐名称', value: snap.plan.name ?? (snap.plan.family === 'token' ? 'Token 套餐' : 'Coding 套餐') },
                ...(snap.plan.subscription?.expires_at_ms
                  ? [{ label: '套餐到期', value: formatDateTime(snap.plan.subscription.expires_at_ms) }]
                  : []),
                { label: '凭证来源', value: view.auth.source === 'manual' ? '手动 Token（加密存储）' : view.auth.label },
                { label: '服务端观测时间', value: formatDateTime(snap.observed_at_ms) },
                { label: '下次自动刷新', value: view.nextRefreshAt ? formatCountdown(view.nextRefreshAt, now) : `每 ${view.settings.refreshIntervalMinutes} 分钟` }
              ]}
            />
          </Box>
        ) : null}

        <Separator />

        <SettingsSection settings={view.settings} auth={view.auth} />

        <Row justify="between" align="center">
          <Link href={consoleUrl}>打开 StepFun Plan 网页</Link>
          <Text size="xs" muted>默认每 {view.settings.refreshIntervalMinutes || DEFAULT_SETTINGS.refreshIntervalMinutes} 分钟刷新</Text>
        </Row>
      </Stack>
    </Box>
  )
}
