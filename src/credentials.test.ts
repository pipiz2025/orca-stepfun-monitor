import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { buildUsageEndpoint, resolveCredential, shortenHome } from './credentials'

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stepfun-auth-test-'))
  mkdirSync(join(dir, '.stepcode'), { recursive: true })
  return dir
}

test('默认读取 ~/.stepcode/auth.json 中的 step_plan OAuth 凭证', () => {
  const home = makeHome()
  try {
    const token = 'step-secret-oauth-token-123456'
    writeFileSync(
      join(home, '.stepcode', 'auth.json'),
      JSON.stringify({ step: { type: 'oauth', access: token, profile: 'step_plan', uid: '100000000000000001' } })
    )
    const cred = resolveCredential({ homeDir: home, env: {} })
    assert.equal(cred.ok, true)
    if (!cred.ok) return
    assert.equal(cred.token, token)
    assert.equal(cred.endpoint, 'https://api.stepfun.com/step_plan/v1/usage')
    assert.equal(cred.region, 'CN')
    assert.equal(cred.profile, 'step_plan')
    assert.equal(cred.uid, '100000000000000001')
    assert.equal(cred.source, 'stepcode')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('海外 step_plan_oversea 凭证与区域覆盖解析正确的 usage 地址', () => {
  const home = makeHome()
  try {
    writeFileSync(
      join(home, '.stepcode', 'auth.json'),
      JSON.stringify({ step: { type: 'oauth', access: 'oversea-token-123456', profile: 'step_plan_oversea' } })
    )
    const auto = resolveCredential({ homeDir: home, env: {} })
    assert.equal(auto.ok, true)
    if (auto.ok) {
      assert.equal(auto.endpoint, 'https://api.stepfun.ai/step_plan/v1/usage')
      assert.equal(auto.region, 'Global')
    }
    const cnOverride = resolveCredential({ homeDir: home, region: 'cn', env: {} })
    assert.equal(cnOverride.ok, true)
    if (cnOverride.ok) {
      assert.equal(cnOverride.endpoint, 'https://api.stepfun.com/step_plan/v1/usage')
      assert.equal(cnOverride.region, 'CN')
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('STEP_CODING_AGENT_DIR 环境变量优先于默认目录，手动 Token 优先于文件', () => {
  const home = makeHome()
  try {
    const agentDir = join(home, 'custom-agent')
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(agentDir, 'auth.json'),
      JSON.stringify({ step: { type: 'oauth', access: 'agent-dir-token-abcdef', profile: 'step_plan' } })
    )
    const fromEnv = resolveCredential({ homeDir: home, env: { STEP_CODING_AGENT_DIR: agentDir } })
    assert.equal(fromEnv.ok, true)
    if (fromEnv.ok) assert.equal(fromEnv.token, 'agent-dir-token-abcdef')

    const manual = resolveCredential({
      homeDir: home,
      env: { STEP_CODING_AGENT_DIR: agentDir },
      manualToken: 'manual-token-987654',
      region: 'oversea'
    })
    assert.equal(manual.ok, true)
    if (manual.ok) {
      assert.equal(manual.source, 'manual')
      assert.equal(manual.token, 'manual-token-987654')
      assert.equal(manual.endpoint, 'https://api.stepfun.ai/step_plan/v1/usage')
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('按量 API Key 与非 Plan Profile 给出明确中文引导而不是误报网络错误', () => {
  const home = makeHome()
  try {
    writeFileSync(
      join(home, '.stepcode', 'auth.json'),
      JSON.stringify({ step: { type: 'api_key', access: 'sk-123456789' } })
    )
    const apiKey = resolveCredential({ homeDir: home, env: {} })
    assert.equal(apiKey.ok, false)
    if (!apiKey.ok) assert.ok(apiKey.reason.includes('step login'))

    writeFileSync(
      join(home, '.stepcode', 'auth.json'),
      JSON.stringify({ step: { type: 'oauth', access: 'some-other-profile-token', profile: 'anthropic' } })
    )
    const other = resolveCredential({ homeDir: home, env: {} })
    assert.equal(other.ok, false)
    if (!other.ok) assert.ok(other.reason.includes('不是 Plan 套餐'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('自定义 authFilePath 支持 ~ 展开，且安全拒绝非 https 接口地址', () => {
  const home = makeHome()
  try {
    mkdirSync(join(home, 'custom'), { recursive: true })
    const customFile = join(home, 'custom', 'my-auth.json')
    writeFileSync(customFile, JSON.stringify({ step: { type: 'oauth', access: 'custom-file-token-123', profile: 'step_plan' } }))
    const cred = resolveCredential({ homeDir: home, authFilePath: '~/custom/my-auth.json', env: {} })
    assert.equal(cred.ok, true)

    const unsafe = buildUsageEndpoint('http://evil.example.com/api')
    assert.equal(unsafe, null)
    const okUrl = buildUsageEndpoint('https://api.stepfun.com/step_plan/')
    assert.equal(okUrl, 'https://api.stepfun.com/step_plan/v1/usage')
    assert.ok(shortenHome(join(home, '.stepcode', 'auth.json'), home).startsWith('~'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
