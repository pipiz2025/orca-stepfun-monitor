import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, assert } from 'orca/testing'
import { getWebSession, sessionCandidatePaths } from './session'

const NOW_SEC = Math.floor(Date.now() / 1000)

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'orca-sf-session-'))
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true })
  })
}

function writeSessionFile(filePath: string, overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 1,
        profile: 'step_plan',
        appId: '10300',
        deviceId: 'device-test-1',
        accessToken: 'at-original-123456',
        refreshToken: 'rt-original-123456',
        accessExpiresAt: NOW_SEC + 1800,
        refreshExpiresAt: NOW_SEC + 20 * 86400,
        ...overrides
      },
      null,
      2
    )
  )
}

test('会话凭证：未过期时直接读取不触发网络刷新', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'step-login.json')
    writeSessionFile(file)
    let called = 0
    const res = await getWebSession({
      sessionFilePath: file,
      fetchImpl: async () => {
        called++
        return new Response('{}', { status: 200 })
      }
    })
    assert.equal(res.ok, true)
    assert.equal(called, 0)
    if (res.ok) {
      assert.equal(res.session.accessToken, 'at-original-123456')
      assert.equal(res.session.authBaseUrl, 'https://platform.stepfun.com')
    }
  })
})

test('会话凭证：accessToken 过期时加锁刷新并原子写回，且不残留 .lock 目录', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'step-login.json')
    writeSessionFile(file, { accessExpiresAt: NOW_SEC - 10 })
    const urls: string[] = []
    const res = await getWebSession({
      sessionFilePath: file,
      fetchImpl: async (input, init) => {
        urls.push(input)
        const cookie = (init?.headers as Record<string, string>).Cookie
        assert.ok(cookie.includes('Oasis-Token=at-original-123456...rt-original-123456'))
        return new Response(
          JSON.stringify({
            accessToken: { raw: 'at-refreshed-abcdef', mode: 2, duration: 1800 },
            refreshToken: { raw: 'rt-refreshed-uvwxyz', mode: 2, duration: 2592000 }
          }),
          { status: 200 }
        )
      }
    })
    assert.equal(res.ok, true)
    assert.equal(urls.length, 1)
    assert.ok(urls[0].endsWith('/passport/proto.api.passport.v1.PassportService/RefreshToken'))
    if (res.ok) assert.equal(res.session.accessToken, 'at-refreshed-abcdef')
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.accessToken, 'at-refreshed-abcdef')
    assert.equal(onDisk.refreshToken, 'rt-refreshed-uvwxyz')
    assert.equal(onDisk.accessExpiresAt > NOW_SEC, true)
    assert.equal(existsSync(`${file}.lock`), false, '锁目录已释放')
  })
})

test('会话凭证：其他进程在锁期间已轮换 refreshToken 时，获锁后直接复用磁盘新会话不发请求', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'step-login.json')
    writeSessionFile(file, { accessExpiresAt: NOW_SEC - 10 })
    const lockDir = `${file}.lock`
    mkdirSync(lockDir)
    // Simulate a concurrent StepCode CLI process holding the lock and rotating tokens.
    setTimeout(() => {
      writeSessionFile(file, {
        accessToken: 'at-other-process-xyz',
        refreshToken: 'rt-other-process-xyz',
        accessExpiresAt: NOW_SEC + 1800
      })
      rmSync(lockDir, { recursive: true, force: true })
    }, 40)

    let networkCalls = 0
    const res = await getWebSession({
      sessionFilePath: file,
      fetchImpl: async () => {
        networkCalls++
        return new Response('{}', { status: 500 })
      }
    })
    assert.equal(res.ok, true)
    assert.equal(networkCalls, 0, '检测到磁盘 refreshToken 已更新，无需重复刷新')
    if (res.ok) assert.equal(res.session.accessToken, 'at-other-process-xyz')
    assert.equal(existsSync(lockDir), false)
  })
})

test('会话凭证：RefreshToken 接口 401 时返回 needsRelogin 且不覆盖原文件、释放锁', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'step-login.json')
    writeSessionFile(file, { accessExpiresAt: NOW_SEC - 10 })
    const res = await getWebSession({
      sessionFilePath: file,
      fetchImpl: async () => new Response('unauthorized', { status: 401 })
    })
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.needsRelogin, true)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.refreshToken, 'rt-original-123456')
    assert.equal(onDisk.accessToken, 'at-original-123456')
    assert.equal(existsSync(`${file}.lock`), false)
  })
})

test('会话凭证：文件缺失或 refresh 已过期时返回友好重登提示', async () => {
  await withTempDir(async (dir) => {
    const missing = await getWebSession({ sessionFilePath: join(dir, 'none.json') })
    assert.equal(missing.ok, false)
    assert.ok(!missing.ok && missing.reason.includes('step login'))

    const expiredFile = join(dir, 'expired.json')
    writeSessionFile(expiredFile, { accessExpiresAt: NOW_SEC - 7200, refreshExpiresAt: NOW_SEC - 10 })
    const expired = await getWebSession({ sessionFilePath: expiredFile })
    assert.equal(expired.ok, false)
    assert.ok(!expired.ok && expired.needsRelogin)

    const paths = sessionCandidatePaths({ sessionFilePath: '~/custom-login.json', homeDir: '/home/tester' })
    assert.equal(paths.length, 1)
    assert.ok(paths[0].endsWith('custom-login.json'))
  })
})
