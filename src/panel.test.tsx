import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { decodeCreditGrantsPayload } from './collectors/credit-grants'
import { DEFAULT_SETTINGS, type PlanUsageSnapshot, type StatusView } from './types'

function tokenView(remaining = '5991000000', total = '8000000000'): StatusView {
  const snapshot: PlanUsageSnapshot = {
    schema_version: 1,
    observed_at_ms: Date.now() - 5000,
    scope: 'personal_account',
    account: { id: '100000000000000001' },
    plan: {
      state: 'known',
      family: 'token',
      name: 'Step Plan Token Plus',
      subscription: { id: '9001', expires_at_ms: Date.now() + 10 * 86_400_000 }
    },
    quota: {
      state: 'known',
      allowed: true,
      reason: null,
      windows: [],
      credit_buckets: [
        { type: 'subscription', total, remaining, used_percent: 25.1, resets_at_ms: null, expires_at_ms: Date.now() + 10 * 86_400_000 },
        { type: 'topup', total: '2000000000', remaining: '1000000000', used_percent: 50, resets_at_ms: null, expires_at_ms: null }
      ]
    }
  }
  return {
    state: 'ready',
    auth: {
      available: true,
      source: 'stepcode',
      label: 'StepCode 凭证（~/.stepcode/auth.json）',
      profile: 'step_plan',
      region: 'CN',
      reason: null
    },
    snapshot,
    fetchedAt: Date.now(),
    lastAttemptAt: Date.now(),
    nextRefreshAt: Date.now() + 60_000,
    error: null,
    needsLogin: false,
    settings: { ...DEFAULT_SETTINGS },
    statusBarText: 'Step 余74.9%'
  }
}

function textDump(p: { tree(): unknown; summary(): string[] }): string {
  return JSON.stringify(p.tree()) + '\n' + p.summary().join('\n')
}

test('Token Plan 面板展示主额度、加油包明细、来源和底栏预览，无运行时警告', async () => {
  const view = tokenView()
  const host = mockHost({ requests: { 'status.get': view } })
  const p = await mount(panel, { host })
  try {
    await p.settled()
    const dump = textDump(p)
    assert.ok(dump.includes('StepFun Plan'), dump.slice(0, 400))
    assert.ok(dump.includes('59.91亿'), dump.slice(0, 600))
    assert.ok(dump.includes('额度桶明细'), dump.slice(0, 600))
    assert.ok(dump.includes('加油包额度'))
    assert.equal(p.errors.length, 0)
    assert.equal(p.warnings.length, 0, `warnings: ${p.warnings.join('; ')}`)
    assert.equal(p.refusals.length, 0, `refusals: ${JSON.stringify(p.refusals)}`)
  } finally {
    await p.unmount()
  }
})

test('赠送额度面板展示赠额总额、余额、到期时间和可用时间规则', async () => {
  const view = tokenView()
  const { pools } = decodeCreditGrantsPayload({
    grants: [{
      series_code: 'test-new-year', name: '元旦惊喜', credit_total: '200000000',
      credit_used: '1234567', credit_residual: '198765433', expire_at: '1893456000',
      usage_rule_desc: '工作日 00:00-23:59、周末 00:00-23:59 可用'
    }]
  })
  view.extra = { status: 'ready', pools, updatedAt: Date.now(), error: null, sourceLabel: 'web session' }
  const host = mockHost({ requests: { 'status.get': view } })
  const p = await mount(panel, { host })
  try {
    await p.settled()
    const dump = textDump(p)
    assert.ok(dump.includes('赠送与模型池额度'), dump.slice(-1200))
    assert.ok(dump.includes('元旦惊喜'), dump.slice(-1200))
    assert.ok(dump.includes('赠送总额') && dump.includes('1亿'), dump.slice(-1200))
    assert.ok(dump.includes('1.99亿') && dump.includes('198,765,433'), dump.slice(-1200))
    assert.ok(dump.includes('有效期至'), dump.slice(-1200))
    assert.ok(dump.includes('工作日 00:00-23:59、周末 00:00-23:59 可用'), dump.slice(-1200))
    assert.equal(p.errors.length, 0)
    assert.equal(p.warnings.length, 0, p.warnings.join('; '))
  } finally {
    await p.unmount()
  }
})

test('点击刷新按钮调用 quota.refresh，手动 Token 保存与设置更新走 worker 通道', async () => {
  const calls: string[] = []
  let current = tokenView()
  const host = mockHost({
    requests: {
      'status.get': () => current,
      'quota.refresh': () => {
        calls.push('quota.refresh')
        return tokenView('6500000000', '8000000000')
      },
      'token.set': (input: { token: string }) => {
        calls.push(`token.set:${input.token}`)
        current = { ...tokenView(), auth: { ...current.auth, source: 'manual' }, statusBarText: 'Step 余81.25%' }
        return current
      },
      'settings.update': (input: { key: string; value: unknown }) => {
        calls.push(`settings.update:${input.key}=${String(input.value)}`)
        current = { ...current, settings: { ...current.settings, [input.key]: input.value } }
        return current
      }
    }
  })
  const p = await mount(panel, { host })
  try {
    await p.settled()
    await p.press({ type: 'Button', text: /刷新/ })
    assert.ok(calls.includes('quota.refresh'), `calls: ${calls.join(', ')}`)

    // Expand settings Collapsible so its inputs become discoverable.
    await p.toggle({ type: 'Collapsible', text: /设置与凭证/ })
    await p.type({ label: '手动 Token（可选，优先于 StepCode 凭证）' }, 'my-manual-token-123456', { replace: true })
    await p.press({ type: 'Button', text: '保存并验证 Token' })
    assert.ok(calls.some((c) => c === 'token.set:my-manual-token-123456'), `calls: ${calls.join(', ')}`)

    await p.select({ label: '刷新间隔' }, '5')
    assert.ok(calls.includes('settings.update:refreshIntervalMinutes=5'), `calls: ${calls.join(', ')}`)
    assert.equal(p.errors.length, 0)
    assert.equal(p.refusals.length, 0)
  } finally {
    await p.unmount()
  }
})

test('未登录与凭证失效场景展示清晰中文引导', async () => {
  const unconfigured: StatusView = {
    ...tokenView(),
    state: 'unconfigured',
    snapshot: null,
    fetchedAt: null,
    error: '未找到 StepCode Plan 登录凭证',
    statusBarText: 'Step 未登录',
    auth: { available: false, source: null, label: '未找到凭证', profile: null, region: null, reason: '未找到 StepCode Plan 登录凭证' }
  }
  const host = mockHost({ requests: { 'status.get': unconfigured } })
  const p = await mount(panel, { host })
  try {
    await p.settled()
    const dump = textDump(p)
    assert.ok(dump.includes('未找到 Step Plan 登录凭证') || dump.includes('未找到 StepCode Plan 登录凭证'))
    assert.equal(p.warnings.length, 0, p.warnings.join('; '))
  } finally {
    await p.unmount()
  }
})
