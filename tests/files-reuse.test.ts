import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, fileWorkspace } from './files-fixture.ts'
import { capture, verify, reuseValidationChecks } from '../src/evidence.ts'
import type { AllowedCheck } from '../src/evidence.ts'

test('文件模式管理员依赖复用保留原执行，正文或模式变化必须实际重跑', async () => {
  const f = fixture(), ws = await fileWorkspace(f)
  const spec = { id: 'c1', command: process.execPath, args: ['-e', "console.log('real verification')"] }
  const allowed: AllowedCheck = { ...spec, dependencies: {
    version: 1, trust: 'host-trusted', inputs: ['a.txt'], environmentHash: 'a'.repeat(64),
  } }
  const before = await capture(ws.cwd, undefined, 'work')
  const checks = await verify(ws.cwd, [spec], before.id, new AbortController().signal,
    { root: join(f.root, 'checks'), allowed: [allowed] })
  assert.equal(checks[0]!.exitCode, 0)
  writeFileSync(join(ws.cwd, 'other.txt'), 'unrelated')
  const changed = await capture(ws.cwd, undefined, 'next')
  const reused = await reuseValidationChecks(ws.cwd, [spec], changed, checks, [allowed])
  assert.equal(reused.length, 1)
  assert.equal(reused[0]!.isolation, undefined)
  assert.equal(reused[0]!.sourceVersion, before.id)
  chmodSync(join(ws.cwd, 'a.txt'), 0o755)
  assert.deepEqual(await reuseValidationChecks(ws.cwd, [spec], await capture(ws.cwd, undefined, 'mode'), checks, [allowed]), [])
  writeFileSync(join(ws.cwd, 'a.txt'), 'new dependency')
  assert.deepEqual(await reuseValidationChecks(ws.cwd, [spec], await capture(ws.cwd, undefined, 'content'), checks, [allowed]), [])
})
