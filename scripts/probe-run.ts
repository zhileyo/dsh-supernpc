import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'

// 隔离宿主探针显式运行，不加入纯本地 check。
const root = resolve(import.meta.dirname, '..')
const runtime = process.env.NPC_RUNTIME_DIR ? resolve(process.env.NPC_RUNTIME_DIR) : resolve(root, '.runtime')
const previewUrl = resolve(runtime, 'preview-url')
const readyTimeout = Number(process.env.NPC_PREVIEW_TIMEOUT_MS ?? 90_000)
assert.ok(Number.isFinite(readyTimeout) && readyTimeout > 0, '宿主就绪超时必须为正数')
await rm(previewUrl, { force: true })

const host = spawn(process.execPath, [resolve(root, 'scripts/host-preview.ts')], {
  cwd: root, stdio: 'inherit', detached: process.platform !== 'win32',
  env: { ...process.env, NPC_RUNTIME_DIR: runtime },
})
let hostError: Error | undefined
host.on('error', error => { hostError = error })
const stopHost = () => {
  if (!host.pid || host.exitCode !== null || host.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(host.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try { process.kill(-host.pid, 'SIGTERM') } catch { host.kill('SIGTERM') }
}
const runProbe = () => new Promise<number>((settle, fail) => {
  const probe = spawn(process.execPath, [resolve(root, 'scripts/host-probe.ts')], {
    cwd: root, stdio: 'inherit', env: { ...process.env, NPC_RUNTIME_DIR: runtime },
  })
  probe.on('exit', code => settle(code ?? 1))
  probe.on('error', fail)
})

try {
  const deadline = Date.now() + readyTimeout
  while (!existsSync(previewUrl)) {
    if (hostError) throw hostError
    assert.equal(host.exitCode, null, `隔离宿主在就绪前退出（code=${host.exitCode}）`)
    assert.equal(host.signalCode, null, '隔离宿主在就绪前被终止')
    assert.ok(Date.now() < deadline, `等待隔离宿主就绪超时（${readyTimeout}ms）`)
    await new Promise<void>(tick => setTimeout(tick, 250))
  }
  assert.ok((await readFile(previewUrl, 'utf8')).trim(), '认证入口为空')
  process.exitCode = await runProbe()
} finally { stopHost() }
