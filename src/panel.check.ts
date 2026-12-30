import { defineCheck } from 'orca/testing'
import type { ExtraPoolQuota, PlanUsageSnapshot, StatusView } from './types'
import { DEFAULT_SETTINGS } from './types'

const now = Date.now()

export const TOKEN_SNAPSHOT: PlanUsageSnapshot = {
  schema_version: 1,
  observed_at_ms: now - 30_000,
  scope: 'personal_account',
  account: { id: '100000000000000001' },
  plan: {
    state: 'known',
    family: 'token',
    name: 'Step Plan Token Plus',
    subscription: { id: '90012345', expires_at_ms: now + 18 * 86_400_000 }
  },
  quota: {
    state: 'known',
    allowed: true,
    reason: null,
    windows: [],
    credit_buckets: [
      {
        type: 'subscription',
        total: '8000000000',
        remaining: '5991000000',
        used_percent: 25.1125,
        resets_at_ms: now + 18 * 86_400_000,
        expires_at_ms: now + 18 * 86_400_000
      },
      {
        type: 'topup',
        total: '2000000000',
        remaining: '1750000000',
        used_percent: 12.5,
        resets_at_ms: null,
        expires_at_ms: now + 300 * 86_400_000
      }
    ]
  }
}

export const CODING_SNAPSHOT: PlanUsageSnapshot = {
  schema_version: 1,
  observed_at_ms: now - 12_000,
  scope: 'personal_account',
  account: { id: '100000000000000001' },
  plan: {
    state: 'known',
    family: 'coding',
    name: 'Step Coding Pro',
    subscription: { id: '90099999', expires_at_ms: now + 10 * 86_400_000 }
  },
  quota: {
    state: 'known',
    allowed: true,
    reason: null,
    windows: [
      { id: 'five_hour', limited: true, used_percent: 68, resets_at_ms: now + 92 * 60_000 },
      { id: 'weekly', limited: true, used_percent: 86, resets_at_ms: now + 3 * 86_400_000 }
    ],
    credit_buckets: []
  }
}

function viewOf(snapshot: PlanUsageSnapshot, overrides: Partial<StatusView> = {}): StatusView {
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
    fetchedAt: now - 10_000,
    lastAttemptAt: now - 10_000,
    nextRefreshAt: now + 50_000,
    error: null,
    needsLogin: false,
    settings: { ...DEFAULT_SETTINGS },
    statusBarText: `Step 余${snapshot.plan.family === 'token' ? '74.9%' : '32%'}`,
    ...overrides
  }
}

const DEEPSEEK_POOL: ExtraPoolQuota = {
  id: 'stepcode-model-pools:deepseek:month',
  poolKey: 'deepseek',
  label: 'DeepSeek',
  models: ['deepseek-v4-pro', 'deepseek-v3.2'],
  window: 'month',
  limit: '800000000',
  used: '176856774',
  remaining: '623143226',
  used_percent: 22.1,
  remaining_percent: 77.9,
  resets_at_ms: now + 15 * 86_400_000,
  source: 'stepcode-model-pools'
}

export default defineCheck({
  tokenPlan: {
    theme: 'dark',
    requests: { 'status.get': viewOf(TOKEN_SNAPSHOT) }
  },
  deepseekPool: {
    theme: 'dark',
    requests: {
      'status.get': viewOf(TOKEN_SNAPSHOT, {
        statusBarText: 'Step 余74.9%·DeepSeek余77.9%',
        extra: {
          status: 'ready',
          pools: [DEEPSEEK_POOL],
          updatedAt: now - 10_000,
          error: null,
          sourceLabel: 'StepCode 控制台会话（step-login.json）'
        }
      })
    }
  },
  multiPoolsLight: {
    theme: 'light',
    requests: {
      'status.get': viewOf(TOKEN_SNAPSHOT, {
        statusBarText: 'Step 余74.9%·DeepSeek余9%·Kimi余82%',
        extra: {
          status: 'ready',
          pools: [
            { ...DEEPSEEK_POOL, remaining: '72000000', used: '728000000', remaining_percent: 9, used_percent: 91 },
            {
              ...DEEPSEEK_POOL,
              id: 'stepcode-model-pools:kimi:month',
              poolKey: 'kimi',
              label: 'Kimi',
              models: ['kimi-k3'],
              remaining: '656000000',
              used: '144000000',
              remaining_percent: 82,
              used_percent: 18
            },
            {
              ...DEEPSEEK_POOL,
              id: 'stepcode-model-pools:claude_code:weekly',
              poolKey: 'claude_code',
              label: 'Claude Code',
              models: [],
              window: 'week',
              limit: '500000000',
              remaining: '450000000',
              used: '50000000',
              remaining_percent: 90,
              used_percent: 10,
              resets_at_ms: null
            }
          ],
          updatedAt: now - 10_000,
          error: null,
          sourceLabel: 'StepCode 控制台会话（step-login.json）'
        }
      })
    }
  },
  tokenPlanLight: {
    theme: 'light',
    requests: { 'status.get': viewOf(TOKEN_SNAPSHOT) }
  },
  codingLowQuota: {
    theme: 'dark',
    requests: {
      'status.get': viewOf(CODING_SNAPSHOT, {
        settings: { ...DEFAULT_SETTINGS, warnRemainingPercent: 20 },
        statusBarText: 'Step 5h余32%·周余14%'
      })
    }
  },
  notLoggedIn: {
    theme: 'dark',
    requests: {
      'status.get': viewOf(TOKEN_SNAPSHOT, {
        state: 'unconfigured',
        snapshot: null,
        fetchedAt: null,
        error: '未找到 StepCode Plan 登录凭证（可先在终端执行 step login，或在下方手动填写 Token）',
        auth: {
          available: false,
          source: null,
          label: '未找到凭证',
          profile: null,
          region: null,
          reason: '未找到 StepCode Plan 登录凭证（可先在终端执行 step login，或在下方手动填写 Token）'
        },
        statusBarText: 'Step 未登录'
      })
    }
  },
  tokenExpired: {
    theme: 'dark',
    requests: {
      'status.get': viewOf(TOKEN_SNAPSHOT, {
        state: 'error',
        needsLogin: true,
        error: '登录凭证已失效（HTTP 401），请重新运行 step login 或更新手动 Token',
        statusBarText: 'Step 凭证失效'
      })
    }
  }
})
