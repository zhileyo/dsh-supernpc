import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, chmodSync, symlinkSync, linkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { capture, verify, reuseValidationChecks, assertChecks, assertWriteAttribution } from '../src/evidence.ts'
import type { AllowedCheck } from '../src/evidence.ts'
import type { Check } from '../src/domain.ts'
import type { ContainerTerminationJournal } from '../src/container.ts'
import { Store } from '../src/store.ts'
import { deletedFileHash } from '../src/scoped-files.ts'
import * as reuse from '../src/check-reuse.ts'

const spec = { id: 'unit', command: process.execPath, args: ['-e', "console.log('real execution')"] }
const authorization: AllowedCheck = {
  command: spec.command, args: [...spec.args],
  dependencies: { version: 1, trust: 'host-trusted', inputs: ['input.txt', 'optional.txt'], environmentHash: 'a'.repeat(64) },
}
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'g04-check-reuse-')))
  const cwd = join(dir, 'repo')
  mkdirSync(cwd)
  execFileSync('git', ['init', '--quiet', '--template=', cwd])
  writeFileSync(join(cwd, 'input.txt'), 'input')
  writeFileSync(join(cwd, 'other.txt'), 'other')
  execFileSync('git', ['add', '.'], { cwd })
  execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture'], { cwd })
  return { dir, cwd, root: join(dir, 'checks'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}
async function source(cwd: string): Promise<reuse.ReusableCheck> {
  const artifact = await capture(cwd, undefined, 'attempt')
  const receipt = await reuse.checkDependencyReceipt(cwd, spec, [authorization], artifact.hash)
  return { ...spec, args: [...spec.args], version: artifact.id, at: '2026-11-23T00:00:00.000Z',
    exitCode: 0, output: 'original actual log', ...receipt,
    isolation: { backend: 'macos-seatbelt', cwd, inputHash: artifact.hash } }
}

test('专项API必须存在', () => {
  assert.equal(typeof reuse.checkDependencyReceipt, 'function')
  assert.equal(typeof reuse.applicableValidationChecks, 'function')
  assert.equal(typeof reuseValidationChecks, 'function')
})

test('无关artifact变化只追加复用记录，保留原日志且不伪造重新执行', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd), preserved = structuredClone(original)
    writeFileSync(join(f.cwd, 'other.txt'), 'changed')
    const artifact = await capture(f.cwd, undefined, 'next')
    const records = await reuseValidationChecks(f.cwd, [spec], artifact, [original], [authorization])
    assert.equal(records.length, 1)
    const record = records[0]!
    assert.equal(record.version, artifact.id)
    assert.equal(record.sourceVersion, original.version)
    assert.equal(record.reusedFrom, reuse.checkRecordHash(original))
    assert.equal(record.dependencyHash, original.dependencyHash)
    assert.equal(record.currentInputs?.artifactHash, artifact.hash)
    assert.equal(record.isolation, undefined)
    assert.match(record.output, /未重新执行/)
    assert.deepEqual(original, preserved)
    assert.deepEqual(reuse.applicableValidationChecks([original, record], artifact, [authorization]), [record])
    assert.deepEqual(reuse.applicableValidationChecks([record], artifact, [authorization]), [])
  } finally { f.cleanup() }
})

test('正文、删除、原缺失文件新增和权限位变化均使依赖失效', async () => {
  for (const change of ['content', 'delete', 'new', 'mode']) {
    const f = fixture()
    try {
      const original = await source(f.cwd)
      if (change === 'content') writeFileSync(join(f.cwd, 'input.txt'), 'new')
      if (change === 'delete') unlinkSync(join(f.cwd, 'input.txt'))
      if (change === 'new') writeFileSync(join(f.cwd, 'optional.txt'), 'new')
      if (change === 'mode') chmodSync(join(f.cwd, 'input.txt'), 0o755)
      const artifact = await capture(f.cwd, undefined, 'next')
      assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], artifact, [original], [authorization]), [], change)
    } finally { f.cleanup() }
  }
})

test('旧合同和模型自报inputs不得启用复用', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd)
    const artifact = await capture(f.cwd, undefined, 'next')
    const modelSpec = { ...spec, dependencies: authorization.dependencies, inputs: ['input.txt'] }
    const legacy = [{ command: spec.command, args: [...spec.args] }]
    assert.equal(await reuse.checkDependencyReceipt(f.cwd, modelSpec, legacy, artifact.hash), undefined)
    assert.deepEqual(await reuseValidationChecks(f.cwd, [modelSpec], artifact, [original], legacy), [])
    const old: Check = { ...original }
    delete (old as reuse.ReusableCheck).dependencyHash
    delete (old as reuse.ReusableCheck).currentInputs
    assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], artifact, [old], [authorization]), [])
  } finally { f.cleanup() }
})

test('管理员输入集、环境、读路径及命令授权变更使复用失效', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd), artifact = await capture(f.cwd, undefined, 'next')
    for (const allowed of [
      { ...authorization, dependencies: { ...authorization.dependencies!, inputs: ['input.txt'] } },
      { ...authorization, dependencies: { ...authorization.dependencies!, environmentHash: 'b'.repeat(64) } },
      { ...authorization, readPaths: [f.dir] },
      { ...authorization, allowModifiedInputs: true },
    ]) assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], artifact, [original], [allowed]), [])
    assert.deepEqual(await reuseValidationChecks(f.cwd, [{ ...spec, args: ['-e', '0'] }], artifact, [original], [authorization]), [])
  } finally { f.cleanup() }
})

test('失败、取消、review和最新失败不得回退旧通过复用', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd), artifact = await capture(f.cwd, undefined, 'next')
    for (const record of [
      { ...original, exitCode: 1 },
      { ...original, interrupted: 'cancelled' as const },
      { ...original, purpose: 'review' as const },
    ]) assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], artifact, [record], [authorization]), [])
    assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], artifact, [original, { ...original, exitCode: 1 }], [authorization]), [])
  } finally { f.cleanup() }
})

test('复用引用直指原执行，多轮不链式伪造；篡改来源和当前摘要不能成为适用证据', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd)
    const artifact = await capture(f.cwd, undefined, 'next')
    const [record] = await reuseValidationChecks(f.cwd, [spec], artifact, [original], [authorization])
    assert.ok(record)
    const next = { ...artifact, id: 'third' }
    const [again] = await reuseValidationChecks(f.cwd, [spec], next, [original, record], [authorization])
    assert.equal(again?.reusedFrom, reuse.checkRecordHash(original))
    for (const forged of [
      { ...record, sourceVersion: 'fake' },
      { ...record, dependencyHash: 'f'.repeat(64) },
      { ...record, currentInputs: { ...record.currentInputs!, artifactHash: 'fake' } },
      { ...record, isolation: original.isolation },
    ]) assert.deepEqual(reuse.applicableValidationChecks([original, forged], artifact, [authorization]), [])
    assert.deepEqual(reuse.applicableValidationChecks([{ ...original, output: 'tampered' }, record], artifact, [authorization]), [])
    assert.deepEqual(reuse.applicableValidationChecks([original, record], artifact, []), [])
  } finally { f.cleanup() }
})

test('适用validation过滤排除review和中断，但保留当前执行失败供质量门判否', async () => {
  const f = fixture()
  try {
    const artifact = await capture(f.cwd, undefined, 'now')
    const current = { ...await source(f.cwd), version: artifact.id }
    assert.deepEqual(reuse.applicableValidationChecks([current, { ...current, purpose: 'review' },
      { ...current, interrupted: 'timeout' }, { ...current, version: 'old' },
      { ...current, exitCode: 2 }], artifact, [authorization]), [current, { ...current, exitCode: 2 }])
  } finally { f.cleanup() }
})

test('合同拒绝非规范路径、目录、重复、空依赖及未声明host trusted信任', async () => {
  const f = fixture()
  try {
    for (const inputs of [[], ['../input.txt'], ['/input.txt'], ['a/../input.txt'], ['a\\b'], ['input.txt', 'input.txt'], ['.git/config'], ['*.txt'], ['a/']]) {
      const allowed = { ...authorization, dependencies: { ...authorization.dependencies!, inputs } }
      assert.throws(() => assertChecks([spec], [allowed]), /依赖/)
    }
    assert.throws(() => assertChecks([spec], [{ ...authorization,
      dependencies: { ...authorization.dependencies!, trust: 'model' as 'host-trusted' } }]), /依赖/)
    mkdirSync(join(f.cwd, 'directory'))
    await assert.rejects(reuse.checkDependencyReceipt(f.cwd, spec, [{ ...authorization,
      dependencies: { ...authorization.dependencies!, inputs: ['directory'] } }], 'hash'), /依赖/)
  } finally { f.cleanup() }
})

test('依赖拒绝软链接、父目录软链接及硬链接', async () => {
  for (const kind of ['symbolic', 'parent', 'hard']) {
    const f = fixture()
    try {
      let path = 'alias'
      if (kind === 'symbolic') symlinkSync(join(f.cwd, 'input.txt'), join(f.cwd, path))
      if (kind === 'hard') linkSync(join(f.cwd, 'input.txt'), join(f.cwd, path))
      if (kind === 'parent') { symlinkSync(f.cwd, join(f.cwd, path)); path = 'alias/input.txt' }
      await assert.rejects(reuse.checkDependencyReceipt(f.cwd, spec, [{ ...authorization,
        dependencies: { ...authorization.dependencies!, inputs: [path] } }], 'hash'), /依赖|链接/)
    } finally { f.cleanup() }
  }
})

test('verify实际执行留下管理员依赖凭证；回调修改合同不能污染本次固定授权', async () => {
  const f = fixture()
  try {
    const allowed = structuredClone(authorization)
    const artifact = await capture(f.cwd, undefined, 'now')
    const records = await verify(f.cwd, [spec], artifact.id, new AbortController().signal, {
      root: f.root, allowed: [allowed],
      onStart() { allowed.dependencies!.inputs = ['other.txt'] },
    })
    const record = records[0] as reuse.ReusableCheck
    assert.equal(record.output.trim(), 'real execution')
    assert.equal(record.reusedFrom, undefined)
    assert.equal(record.currentInputs?.artifactHash, artifact.hash)
    assert.deepEqual(record.currentInputs?.files.map(file => file.path), ['input.txt', 'optional.txt'])
    assert.match(record.dependencyHash!, /^[a-f0-9]{64}$/)
  } finally { f.cleanup() }
})

test('过期artifact不得绑定复用，重复spec不得重复追加', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd), artifact = await capture(f.cwd, undefined, 'next')
    writeFileSync(join(f.cwd, 'other.txt'), 'changed after artifact')
    await assert.rejects(reuseValidationChecks(f.cwd, [spec], artifact, [original], [authorization]), /版本|成果|输入/)
    const current = await capture(f.cwd, undefined, 'current')
    const records = await reuseValidationChecks(f.cwd, [spec, spec], current, [original], [authorization])
    assert.equal(records.length, 1)
    assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], current, [original, ...records], [authorization]), [])
  } finally { f.cleanup() }
})

test('真实执行日志可直接复用给新artifact，JSON持久化后过滤仍能确认来源', async () => {
  const f = fixture()
  try {
    const artifact = await capture(f.cwd, undefined, 'initial')
    const checks = await verify(f.cwd, [spec], artifact.id, new AbortController().signal, {
      root: f.root, allowed: [authorization],
    })
    writeFileSync(join(f.cwd, 'other.txt'), 'next artifact')
    const current = await capture(f.cwd, undefined, 'next')
    const records = await reuseValidationChecks(f.cwd, [spec], current, checks, [authorization])
    assert.equal(records.length, 1)
    assert.equal(records[0]!.sourceVersion, artifact.id)
    assert.equal(checks[0]!.output.trim(), 'real execution')
    const persisted: Check[] = JSON.parse(JSON.stringify([...checks, ...records]))
    assert.deepEqual(reuse.applicableValidationChecks(persisted, current, [authorization]), records)
  } finally { f.cleanup() }
})

test('执行期修改副本不保存依赖通过凭证；必须结清生命周期', async () => {
  const f = fixture()
  let saved = false, settled = false
  try {
    const modifying = { id: 'mutating', command: process.execPath,
      args: ['-e', "require('node:fs').writeFileSync('input.txt','modified'); console.log('pass')"] }
    await assert.rejects(verify(f.cwd, [modifying], 'v', new AbortController().signal, {
      root: f.root, allowed: [{ ...authorization, command: modifying.command, args: modifying.args }],
      onCheck() { saved = true }, onFinish() { settled = true },
    }), /执行期间输入变化/)
    assert.equal(saved, false)
    assert.equal(settled, true)
  } finally { f.cleanup() }
})

test('host trusted明确不是文件读隔离：真实验证器仍可读取未声明文件', async () => {
  const f = fixture()
  try {
    const reading = { id: 'reading', command: process.execPath,
      args: ['-e', "console.log(require('node:fs').readFileSync('other.txt','utf8'))"] }
    const checks = await verify(f.cwd, [reading], 'v', new AbortController().signal, {
      root: f.root, allowed: [{ ...authorization, command: reading.command, args: reading.args }],
    })
    assert.equal(checks[0]!.output.trim(), 'other')
    assert.ok((checks[0] as reuse.ReusableCheck).dependencyHash)
    // This administrator promise is intentionally false. It demonstrates why only
    // an audited, deterministic validator may receive the host-trusted contract.
  } finally { f.cleanup() }
})

test('无依赖合同的真实执行不产生复用字段，重复固定授权拒绝', async () => {
  const f = fixture()
  try {
    const legacy = { command: spec.command, args: [...spec.args] }
    const [check] = await verify(f.cwd, [spec], 'v', new AbortController().signal, {
      root: f.root, allowed: [legacy],
    })
    assert.equal((check as reuse.ReusableCheck).dependencyHash, undefined)
    assert.equal((check as reuse.ReusableCheck).currentInputs, undefined)
    assert.throws(() => assertChecks([spec], [legacy, authorization]), /依赖授权重复/)
  } finally { f.cleanup() }
})

test('合同变更也使当前artifact的旧依赖凭证失效，而非只影响跨版本复用', async () => {
  const f = fixture()
  try {
    const original = await source(f.cwd), artifact = await capture(f.cwd, undefined, 'current')
    const current = { ...original, version: artifact.id }
    const changed = { ...authorization, dependencies: { ...authorization.dependencies!, environmentHash: 'c'.repeat(64) } }
    assert.deepEqual(reuse.applicableValidationChecks([current], artifact, [changed]), [])
    assert.deepEqual(reuse.applicableValidationChecks([current], artifact, []), [])
  } finally { f.cleanup() }
})

test('执行后扫描抛错仍须确认进程已结清，不能遗留activeValidation', async () => {
  const f = fixture()
  let settled = false
  try {
    const linking = { id: 'linking', command: process.execPath,
      args: ['-e', "require('node:fs').symlinkSync('input.txt','alias')"] }
    await assert.rejects(verify(f.cwd, [linking], 'v', new AbortController().signal, {
      root: f.root, allowed: [{ ...authorization, command: linking.command, args: linking.args }],
      onFinish() { settled = true },
    }), /链接/)
    assert.equal(settled, true)
  } finally { f.cleanup() }
})

test('G04接入保留deletedFileHash归因：已登记删除可通过且依赖检查失效', async () => {
  const f = fixture(), store = new Store(join(f.dir, 'state'))
  try {
    const task = store.intake({ source: 'g04', text: '删除文件', sessionId: 's', cwd: f.cwd })
    const before = await capture(f.cwd, undefined, 'before'), check = await source(f.cwd)
    unlinkSync(join(f.cwd, 'input.txt'))
    const after = await capture(f.cwd, undefined, 'delete')
    await assertWriteAttribution(f.cwd, before, after, { ...task, writes: [{
      id: 'deletion', attemptId: 'delete', path: 'input.txt', at: new Date().toISOString(),
      beforeHash: createHash('sha256').update('input').digest('hex'), afterHash: deletedFileHash, state: 'written',
    }] })
    assert.deepEqual(await reuseValidationChecks(f.cwd, [spec], after, [check], [authorization]), [])
  } finally { store.close(); f.cleanup() }
})

test('evidence转传OCI terminationJournal，缺失容器不能替代持久停止回执', async () => {
  const f = fixture()
  let read = false
  const journal: ContainerTerminationJournal = {
    stopping() { throw new Error('must not stop an absent container') },
    stopped() { throw new Error('must not confirm an absent container') },
    read() { read = true; return undefined },
  }
  try {
    const oci = { id: 'oci', command: 'trusted', args: [] }
    await assert.rejects(verify(f.cwd, [oci], 'oci-v', new AbortController().signal, {
      root: f.root, terminationJournal: journal,
      allowed: [{ ...oci, container: { executable: '/usr/bin/true',
        runtime: { kind: 'docker', executable: '/usr/bin/true', image: `validator@sha256:${'b'.repeat(64)}` } } }],
      containerExec: async (_program, args) => {
        if (args[0] === 'image') return { exitCode: 0, stdout: JSON.stringify([{ Id: `sha256:${'b'.repeat(64)}`, RepoDigests: [`validator@sha256:${'b'.repeat(64)}`], Config: { Env: [] } }]), stderr: '' }
        if (args[0] === 'create') return { exitCode: 0, stdout: 'a'.repeat(64), stderr: '' }
        if (args[0] === 'container') return { exitCode: 1, stdout: '', stderr: `Error: No such container: ${args.at(-1)}` }
        throw new Error(`unexpected ${args.join(' ')}`)
      },
    }), /容器终止待核/)
    assert.equal(read, true)
  } finally { f.cleanup() }
})
