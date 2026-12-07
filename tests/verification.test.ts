import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, statSync, symlinkSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { verificationWorkspace } from '../src/workspace.ts'
import { verify, assertChecks } from '../src/evidence.ts'
import { assertIsolationAvailable } from '../src/isolation.ts'

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'g08-verification-')))
  const cwd = join(dir, 'repo')
  mkdirSync(cwd)
  execFileSync('git', ['init', '--quiet', '--template=', cwd])
  writeFileSync(join(cwd, 'result.txt'), 'original')
  writeFileSync(join(cwd, 'validator.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  execFileSync('git', ['add', '.'], { cwd })
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture'], { cwd })
  return { dir, cwd, root: join(dir, 'checks'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
const spec = { id: 'c1', command: process.execPath, args: ['-e', "console.log('verified')"] }

test('多进程能力请求必须明确停办而非忽略或回落进程组', async () => {
  await assert.rejects(assertIsolationAvailable({ processes: 'multiple' }), /可靠.*后代|后代.*可靠/)
  const npm = { id: 'npm', command: 'npm', args: ['--offline', 'run', 'check'] }
  assert.throws(() => assertChecks([npm], [npm]), /可靠.*后代|后代.*可靠/)
})

test('验证副本根目录不能位于来源内，也不能经软链接创建', async () => {
  const f = fixture()
  try {
    await assert.rejects(verificationWorkspace(f.cwd, join(f.cwd, 'checks')), /来源|重叠/)
    mkdirSync(f.root)
    const link = join(f.dir, 'linked-checks')
    symlinkSync(f.root, link)
    await assert.rejects(verificationWorkspace(f.cwd, link), /规范|软链接/)
  } finally { f.cleanup() }
})

test('验证复制保留可执行位，并记录全部普通文件的树摘要', async () => {
  const f = fixture()
  try {
    const snapshot = await verificationWorkspace(f.cwd, f.root)
    assert.equal(statSync(join(snapshot.cwd, 'validator.sh')).mode & 0o777, 0o755)
    assert.match(snapshot.treeHash, /^[a-f0-9]{64}$/)
  } finally { f.cleanup() }
})

test('验证复制拒绝硬链接和嵌套软链接目录，不读取链接目标', async () => {
  for (const hard of [false, true]) {
    const f = fixture()
    try {
      if (hard) linkSync(join(f.cwd, 'result.txt'), join(f.cwd, 'hard.txt'))
      else symlinkSync(f.dir, join(f.cwd, 'linked-directory'))
      await assert.rejects(verificationWorkspace(f.cwd, f.root), /链接/)
    } finally { f.cleanup() }
  }
})

test('启动前回调取得当前副本和版本，改动已跟踪文件不能被净 diff 摘要漏掉', async () => {
  const f = fixture()
  let called = false, started = false
  try {
    await assert.rejects(verify(f.cwd, [spec], 'review-v1', new AbortController().signal, {
      root: f.root,
      verifyInputs(input) {
        called = true
        assert.notEqual(input.cwd, f.cwd)
        assert.equal(input.version, 'review-v1')
        assert.equal(input.spec.id, spec.id)
        assert.match(input.treeHash, /^[a-f0-9]{64}$/)
        writeFileSync(join(input.cwd, 'result.txt'), 'swapped')
      },
      onPid() { started = true },
    }), /副本|输入|版本/)
    assert.equal(called, true)
    assert.equal(started, false)
  } finally { f.cleanup() }
})

test('启动前回调改动来源或取消都不得启动验证器', async () => {
  for (const cancel of [false, true]) {
    const f = fixture()
    const controller = new AbortController()
    let started = false
    try {
      await assert.rejects(verify(f.cwd, [spec], 'v', controller.signal, {
        root: f.root,
        verifyInputs() {
          if (cancel) controller.abort()
          else writeFileSync(join(f.cwd, 'result.txt'), 'changed')
        },
        onPid() { started = true },
      }))
      assert.equal(started, false)
    } finally { f.cleanup() }
  }
})

test('回调不能替换副本 Git 元数据，即使 HEAD 和净 diff 未变化', async () => {
  const f = fixture()
  let started = false
  try {
    await assert.rejects(verify(f.cwd, [spec], 'v', new AbortController().signal, {
      root: f.root,
      verifyInputs(input) { writeFileSync(join(input.cwd, '.git', 'config'), '[core]\nrepositoryformatversion=0\nbare=false\n[changed]\nvalue=true\n') },
      onPid() { started = true },
    }), /Git|元数据|输入/)
    assert.equal(started, false)
  } finally { f.cleanup() }
})

test('verify 自身拦截多进程命令，onStart 不得篡改原始授权参数', async () => {
  const f = fixture()
  try {
    await assert.rejects(verify(f.cwd, [{ id: 'npm', command: 'npm', args: ['--offline', 'run', 'check'] }], 'v', new AbortController().signal, { root: f.root }), /可靠.*后代/)
    const mutable = { ...spec, args: [...spec.args] }
    const result = await verify(f.cwd, [mutable], 'v', new AbortController().signal, {
      root: f.root,
      allowed: [{ ...spec, args: [...spec.args] }],
      onStart() { mutable.args[1] = "console.log('not-authorized')" },
    })
    assert.equal(result[0]!.output.trim(), 'verified')
  } finally { f.cleanup() }
})
