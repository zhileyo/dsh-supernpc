import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertChecks } from '../src/evidence.ts'

test('实际 Node 参数语义：等号/分离形式、覆盖与 -- 分界不能绕过进程护栏', () => {
  for (const args of [
    ['--test', '--test-isolation=none'], ['--test-isolation', 'none', '--test'],
    ['--test', '--test-isolation=process', '--test-isolation=none'],
    ['--test', '--test-isolation=none', '--', '--test-isolation=process'],
    ['-e', '"--watch"', '--'], ['--', '--watch'],
  ]) assert.doesNotThrow(() => assertChecks([{ id: 'node', command: process.execPath, args }], [{ command: process.execPath, args }]))
  for (const args of [
    ['--test'], ['--test', '--test-isolation=none', '--test-isolation=process'],
    ['--run=check'], ['--run', 'check'], ['--watch', 'file.ts'], ['--watch-path=src', 'file.ts'],
  ]) assert.throws(() => assertChecks([{ id: 'node', command: process.execPath, args }], [{ command: process.execPath, args }]), /多进程|后代/)
})

test('立项明确的内联子进程检查收到具体能力补正，精确容器合同仍可用', () => {
  const args = ['-e', "const {execFileSync}=require('node:child_process');execFileSync(process.execPath,['cli.mjs'])"]
  const spec = { id: 'c5', command: process.execPath, args }
  assert.throws(() => assertChecks([spec], []), /检查 c5.*child_process.*同进程直接调用 CLI/)
  assert.doesNotThrow(() => assertChecks([spec], [{ ...spec, container: {
    runtime: { kind: 'docker', executable: '/usr/bin/docker', image: `validator@sha256:${'a'.repeat(64)}` },
    executable: '/usr/bin/node',
  } }]))
  assert.doesNotThrow(() => assertChecks([{ ...spec, args: ['-e', "console.log('child_process')"] }], []))
})
