import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Store } from '../src/store.ts'
import { Pipeline, type Runner } from '../src/pipeline.ts'
import { verify, assertChecks } from '../src/evidence.ts'
import type { ContainerExec, ContainerReference } from '../src/container.ts'
import { fixtureContract } from './fixture-contract.ts'

function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'npc-container-pipeline-')))
  const source = join(directory, 'source')
  execFileSync('git', ['init', '-q', '--template=', source])
  const store = new Store(join(directory, 'ledger'))
  const runtime = { kind: 'docker' as const, executable: process.execPath, image: `validator@sha256:${'b'.repeat(64)}` }
  const spec = { id: 'npm', command: 'npm', args: ['--offline', 'run', 'check'] }
  const allowed = { ...spec, container: { runtime, executable: '/usr/bin/npm' } }
  let created = 0, workers = 0, removed = false, blockCleanup = true, foreign = false, started = false
  let args: readonly string[] = [], ref: ContainerReference | undefined
  const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
  const exec: ContainerExec = async (_command, request) => {
    if (request[0] === 'image') return ok(JSON.stringify([{ Id: `sha256:${'f'.repeat(64)}`, RepoDigests: [runtime.image], Config: { Env: ['PATH=/usr/bin:/bin'] } }]))
    if (request[0] === 'create') {
      created++
      args = request
      removed = false
      started = false
      ref = store.list()[0]!.activeValidation?.container?.reference
      assert.ok(ref, 'CLI create 前必须持久精确容器身份')
      assert.ok(request.includes(`--label`) && request.includes(`dsh.onenpc.token=${ref.token}`))
      return ok('a'.repeat(64))
    }
    if (request[0] === 'start') { started = true; return ok('actual validator output') }
    if (request[0] === 'rm') {
      if (created === 2 && blockCleanup) return { exitCode: 1, stdout: '', stderr: 'daemon unavailable' }
      removed = true
      return ok()
    }
    if (request.includes('inspect')) {
      if (removed) return { exitCode: 1, stdout: '', stderr: `Error: No such container: ${request.at(-1)}` }
      const mounts = args.filter(a => a.startsWith('type=bind,')).map(value => {
        const parts = Object.fromEntries(value.split(',').filter(p => p.includes('=')).map(p => p.split('=')))
        return { Type: 'bind', Source: parts.src, Destination: parts.dst, RW: true }
      })
      const entry = args.find(value => value.startsWith('--entrypoint='))!.slice('--entrypoint='.length)
      const tail = args.slice(args.indexOf(runtime.image) + 1)
      const env = ['PATH=/usr/bin:/bin', ...args.flatMap((value, index) => value === '--env' ? [args[index + 1]!] : [])]
      return ok(JSON.stringify([{
        Id: 'a'.repeat(64), Name: `/${ref!.name}`, Image: `sha256:${'f'.repeat(64)}`,
        Path: entry || tail[0], Args: entry ? tail : tail.slice(1),
        Config: { WorkingDir: '/verification', Entrypoint: entry ? [entry] : [], Cmd: tail, Env: env,
          Labels: { 'dsh.onenpc.task': ref!.taskId, 'dsh.onenpc.execution': ref!.executionId,
          'dsh.onenpc.token': foreign ? 'foreign' : ref!.token } },
        State: { Status: started ? 'exited' : 'created', Running: false, ExitCode: 0, Error: '',
          StartedAt: started ? '2026-11-23T00:00:00Z' : '0001-01-01T00:00:00Z',
          FinishedAt: started ? '2026-11-23T00:00:01Z' : '0001-01-01T00:00:00Z' },
        HostConfig: { ReadonlyRootfs: true, Privileged: false, NetworkMode: 'none', PidMode: '', IpcMode: 'private',
          PidsLimit: 128, Memory: 512 * 1024 * 1024, MemorySwap: 512 * 1024 * 1024,
          CapDrop: ['ALL'], CapAdd: [], RestartPolicy: { Name: 'no', MaximumRetryCount: 0 }, SecurityOpt: ['no-new-privileges'] }, Mounts: mounts,
      }]))
    }
    throw new Error('unexpected CLI call')
  }
  const runner: Runner = { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: 'plan', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
      scope: ['a.txt'], criteria: [{ id: 'a', text: '正文完成' }], checks: [spec],
    }) }
    if (input.role === 'work') {
      workers++
      writeFileSync(join(input.cwd!, 'a.txt'), 'done')
      return { childId: input.attemptId, output: '【施工方案】正文\n【回奏】已完成' }
    }
    return { childId: input.attemptId, output: 'review', structured: {
      version: input.version, intent: 'change', coversOriginal: true, criteriaVersion: 1, verdict: 'pass', body: '独立复核',
      items: [{ id: 'a', passed: true, evidence: [`artifact:${input.version}`, 'check:npm',
        ...(input.prompt.includes('"id":"second"') ? ['check:second'] : [])] }], reasons: [],
    } }
  } }
  const pipeline = new Pipeline(store, runner, { allowedChecks: [allowed], containerExec: exec })
  const task = store.intake({ source: 's:1', sessionId: 's', text: '修改正文', cwd: source })
  return { store, task, pipeline, allowed, source, directory, exec,
    get workers() { return workers }, get created() { return created },
    allowCleanup() { blockCleanup = false }, foreign(value: boolean) { foreign = value },
    cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('容器环境允许多进程验证，其他参数不继承容器能力', () => {
  const f = fixture()
  try {
    assert.doesNotThrow(() => assertChecks([f.allowed], [f.allowed]))
    assert.throws(() => assertChecks([{ ...f.allowed, args: ['run', 'other'] }], [f.allowed]), /多进程|后代/)
  } finally { f.cleanup() }
})

test('流水线容器终止未知保留租约；重启精确对账后续办不重复施工', async () => {
  const f = fixture()
  try {
    await f.pipeline.run(f.task.id)
    let task = f.store.get(f.task.id)
    assert.equal(task.status, 'stopped')
    assert.equal(f.workers, 1, task.stopReason)
    assert.ok(task.activeValidation?.container?.reference.id)
    assert.ok(task.workspaceLease)
    assert.equal(task.checks.length, 0, '未知终止不能保存为已结验证')
    f.foreign(true)
    await f.pipeline.reconcile(task.id)
    assert.ok(f.store.get(task.id).activeValidation)
    assert.throws(() => f.pipeline.resume(task.id), /待核/)
    f.foreign(false)
    f.allowCleanup()
    f.store.save({ ...f.store.get(task.id), status: 'running' }, 'simulate-host-restart')
    await f.pipeline.recover()
    task = f.store.get(task.id)
    assert.equal(task.status, 'stopped', '未持久验证结果不能凭结束擅自自动交付')
    assert.equal(task.activeValidation, undefined)
    assert.equal(task.workspaceLease, undefined)
    await f.pipeline.resume(task.id)
    task = f.store.get(task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(f.workers, 1)
    assert.equal(task.checks.length, 1)
    assert.equal(task.checks[0]!.purpose, 'review')
    assert.ok(task.checks.every(c => c.isolation?.backend === 'oci'))
    assert.notEqual(task.checks[0]!.isolation?.cwd, task.workspace!.cwd)
    assert.equal(f.created, 3, '开工探针、未知刑部验证、刑部重跑各一次')
  } finally { f.cleanup() }
})

test('容器启动前输入篡改阻止 create，并保存明确未启动的失败证据', async () => {
  const f = fixture()
  let calls = 0, reserved = 0
  try {
    const checks = await verify(f.source, [f.allowed], 'v1', new AbortController().signal, {
      root: join(f.directory, 'verification'), allowed: [f.allowed],
      containerExec: async (_command, request) => {
        if (request[0] === 'image') return { exitCode: 0, stdout: JSON.stringify([{
          Id: `sha256:${'f'.repeat(64)}`, RepoDigests: [f.allowed.container.runtime.image], Config: { Env: [] },
        }]), stderr: '' }
        calls++
        throw new Error('must not execute')
      },
      onContainer() { reserved++ },
      verifyInputs(input) { writeFileSync(join(input.cwd, 'changed.txt'), 'foreign') },
    })
    assert.equal(calls, 0)
    assert.equal(reserved, 1)
    assert.equal(checks[0]!.interrupted, 'start-failed')
    assert.match(checks[0]!.output, /输入|副本|版本/)
  } finally { f.cleanup() }
})

test('开工多条探针在第二条失联后接续，不能以已有一条探针跳过能力门', async () => {
  const f = fixture()
  try {
    f.store.save({ ...f.task, phase: 'work', grade: 'S1', criteriaVersion: 1, plan: fixtureContract(f.task.text, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false },
      scope: ['a.txt'], criteria: [{ id: 'a', text: '正文完成' }],
      checks: [{ id: 'npm', command: f.allowed.command, args: f.allowed.args },
        { id: 'second', command: f.allowed.command, args: f.allowed.args }],
    }) }, 'test-two-probes')
    await f.pipeline.run(f.task.id)
    assert.equal(f.workers, 0)
    assert.equal(f.store.get(f.task.id).probes?.length, 1)
    f.allowCleanup()
    await f.pipeline.reconcile(f.task.id)
    await f.pipeline.resume(f.task.id)
    const task = f.store.get(f.task.id)
    assert.equal(task.status, 'delivered', task.stopReason)
    assert.equal(task.probes?.length, 2)
    assert.equal(f.workers, 1)
    assert.equal(f.created, 5, '三次开工探针（含失联后的重跑）和两次刑部验证')
  } finally { f.cleanup() }
})
