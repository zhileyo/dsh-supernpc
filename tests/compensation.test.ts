import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { Store } from '../src/store.ts'
import type { WriteRecord } from '../src/domain.ts'
import { capture } from '../src/evidence.ts'
import { git, gitBase, createTaskWorkspace, claimWorkspace, type TaskWorkspace } from '../src/workspace.ts'
import { compensateFailure, type CompensationItem } from '../src/compensation.ts'
import { Pipeline } from '../src/pipeline.ts'
import type { RunInput, RunResult } from '../src/pipeline.ts'
import type { Artifact, Task } from '../src/domain.ts'

const hash = (text: string | null) => text === null ? null : createHash('sha256').update(text).digest('hex')
const content = (path: string) => {
  try { return readFileSync(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
async function fixture(previous = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'npc-compensation-')))
  const source = join(root, 'source')
  mkdirSync(source)
  await git(source, ['init', '--quiet', '--template='])
  writeFileSync(join(source, 'a.txt'), 'original')
  await git(source, ['add', 'a.txt'])
  await git(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture'])
  const store = new Store(join(root, 'data'))
  const initial = store.intake({ source: root, sessionId: 's', text: 'restore', cwd: source })
  const lease = await claimWorkspace(source, initial.id, 'lease')
  const workspace = await createTaskWorkspace({ source, cwd: join(root, 'work', 'repo'), taskId: initial.id,
    token: 'workspace', base: await gitBase(source), state: 'reserved' })
  if (previous) writeFileSync(join(workspace.cwd, 'a.txt'), 'previous success')
  const before = await capture(workspace.cwd, undefined, 'failed')
  const artifact = previous ? { ...before, attemptId: 'success' } : undefined
  const writes: WriteRecord[] = []
  const write = (path: string, next: string) => {
    const full = join(workspace.cwd, path)
    const original = content(full)
    const beforeMode = original === null ? undefined : statSync(full).mode & 0o777
    writeFileSync(full, next)
    writes.push({ id: `w${writes.length}`, attemptId: 'failed', at: new Date().toISOString(), path,
      beforeContent: original, ...(beforeMode === undefined ? {} : { beforeMode }), afterMode: statSync(full).mode & 0o777,
      beforeHash: hash(original), afterHash: hash(next)!, state: 'written' })
  }
  write('a.txt', 'intermediate')
  write('a.txt', 'failed edit')
  write('new.txt', 'failed new')
  const task = store.save({ ...initial, status: 'stopped', workspace, workspaceLease: lease, workspaceToken: lease.token,
    plan: { kind: 'change', factors: {}, scope: ['a.txt', 'new.txt'], criteria: [], checks: [], budget: 3 },
    calls: 9, steps: 12, budgetBaseline: before, artifacts: artifact ? [artifact] : [],
    attempts: [{ id: 'failed', role: 'work', round: 2, input: '', startAt: new Date().toISOString(),
      endAt: new Date().toISOString(), state: 'settled', termination: 'confirmed', error: 'failed',
      cwd: workspace.cwd, beforeSnapshot: before }], writes }, 'fixture')
  const apply = async (ws: TaskWorkspace, item: CompensationItem) => {
    const persisted = store.get(task.id).compensation
    assert.ok(persisted?.items.some(i => i.path === item.path && i.state === 'pending'))
    const full = join(ws.cwd, item.path)
    assert.equal(hash(content(full)), item.expectedHash, 'CAS conflict')
    if (item.restoreContent === null) rmSync(full)
    else {
      writeFileSync(full, item.restoreContent)
      chmodSync(full, item.restoreMode!)
    }
  }
  return { root, store, task, workspace, before, writes, apply,
    close() { store.close(); rmSync(root, { recursive: true, force: true }) } }
}

test('失败修改与新增按连续链恢复，保留现场、预算和写记录', async () => {
  const f = await fixture()
  try {
    const result = await compensateFailure(f.store, f.task.id, f.apply)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'original')
    assert.equal(content(join(f.workspace.cwd, 'new.txt')), null)
    assert.equal(result.compensation?.state, 'completed')
    assert.equal(result.compensation?.failureSnapshot.files.find(p => p.path === 'a.txt')?.content, 'failed edit')
    assert.equal(result.workspaceSnapshot?.hash, f.before.hash)
    assert.equal(result.workspaceAttributed, true)
    assert.equal(result.attributionHash, f.before.hash)
    assert.equal(result.attempts[0]?.consumed, true)
    assert.deepEqual(result.writes, f.writes)
    assert.equal(result.calls, 9)
    assert.equal(result.steps, 12)
    assert.deepEqual(result.budgetBaseline, f.before)
    assert.ok(f.store.events(f.task.id).some(e => e.kind === 'compensation-intent'))
  } finally { f.close() }
})

test('外部同路径变化不覆盖，其他路径可恢复且不伪造归因', async () => {
  const f = await fixture()
  try {
    writeFileSync(join(f.workspace.cwd, 'a.txt'), 'external')
    const result = await compensateFailure(f.store, f.task.id, f.apply)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'external')
    assert.equal(content(join(f.workspace.cwd, 'new.txt')), null)
    assert.equal(result.compensation?.state, 'blocked')
    assert.equal(result.compensation?.items.find(i => i.path === 'a.txt')?.state, 'blocked')
    assert.equal(result.workspaceAttributed, false)
    assert.ok(result.workspaceLease)
  } finally { f.close() }
})

test('前轮成功成果和历史 artifacts 不被回退', async () => {
  const f = await fixture(true)
  try {
    const result = await compensateFailure(f.store, f.task.id, f.apply)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'previous success')
    assert.deepEqual(result.artifacts, f.task.artifacts)
    assert.equal(result.workspaceSnapshot?.hash, f.before.hash)
  } finally { f.close() }
})

test('持久 intent 后 adapter 故障保留 pending，重启只按原合同核对', async () => {
  for (const applied of [false, true]) {
    const f = await fixture()
    try {
      const first = await compensateFailure(f.store, f.task.id, async (ws, item) => {
        if (applied) await f.apply(ws, item)
        throw new Error('adapter interrupted')
      })
      assert.equal(first.compensation?.state, 'unknown')
      assert.equal(first.compensation?.items[0]?.state, 'pending')
      assert.ok(first.workspaceLease)
      const contract = first.compensation!.failureSnapshot
      f.store.close()
      const reopened = new Store(join(f.root, 'data'))
      let calls = 0
      try {
        const result = await compensateFailure(reopened, f.task.id, async (ws, item) => {
          calls++
          const full = join(ws.cwd, item.path)
          assert.equal(hash(content(full)), item.expectedHash)
          if (item.restoreContent === null) rmSync(full)
          else { writeFileSync(full, item.restoreContent); chmodSync(full, item.restoreMode!) }
        })
        assert.equal(result.compensation?.state, 'completed')
        assert.equal(calls, applied ? 1 : 2)
        assert.deepEqual(result.compensation?.failureSnapshot, contract)
      } finally { reopened.close() }
    } finally { f.close() }
  }
})

test('未知在途、活动执行、旧正文和不规范路径一律不调用 adapter', async () => {
  for (const mode of ['unknown', 'active', 'validation', 'delivery', 'missing', 'hash', 'chain', 'mode',
    'path', 'absolute', 'backslash', 'git', 'scope', 'accepted', 'lease', 'snapshot', 'termination']) {
    const f = await fixture()
    try {
      let task = f.store.get(f.task.id)
      if (mode === 'unknown') task.writes![0]!.state = 'unknown'
      if (mode === 'active') task.activeAttempt = 'failed'
      if (mode === 'validation') task.activeValidation = { cwd: f.workspace.cwd, state: 'reserved' }
      if (mode === 'delivery') task.activeDelivery = { version: 'v', hash: 'h' }
      if (mode === 'missing') delete task.writes![0]!.beforeContent
      if (mode === 'hash') task.writes![0]!.beforeContent = 'wrong'
      if (mode === 'chain') task.writes![1]!.beforeHash = hash('wrong')
      if (mode === 'mode') delete task.writes![0]!.beforeMode
      if (mode === 'path') task.writes![0]!.path = '../a.txt'
      if (mode === 'absolute') task.writes![0]!.path = '/a.txt'
      if (mode === 'backslash') task.writes![0]!.path = 'dir\\a.txt'
      if (mode === 'git') task.writes![0]!.path = '.git/config'
      if (mode === 'scope') task.plan!.scope = ['new.txt']
      if (mode === 'accepted') task.artifacts.push(f.before)
      if (mode === 'lease') task.workspaceLease!.token = 'wrong'
      if (mode === 'snapshot') task.attempts[0]!.beforeSnapshot!.diff = 'tampered'
      if (mode === 'termination') task.attempts[0]!.termination = 'unknown'
      task = f.store.save(task, 'invalid')
      let calls = 0
      await assert.rejects(compensateFailure(f.store, task.id, async () => { calls++ }))
      assert.equal(calls, 0, mode)
      assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'failed edit')
    } finally { f.close() }
  }
})

test('后续路径恢复期间先前路径发生外部变更，最终不得记为全部恢复', async () => {
  const f = await fixture()
  try {
    const result = await compensateFailure(f.store, f.task.id, async (ws, item) => {
      await f.apply(ws, item)
      if (item.path === 'new.txt') writeFileSync(join(ws.cwd, 'a.txt'), 'external late')
    })
    assert.equal(result.compensation?.state, 'blocked')
    assert.equal(result.compensation?.items[0]?.state, 'blocked')
    assert.equal(result.workspaceAttributed, false)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'external late')
  } finally { f.close() }
})

test('pending 恢复拒绝被改写的原合同或 mode，不扩大恢复范围', async () => {
  for (const mode of ['contract', 'mode', 'failure-snapshot']) {
    const f = await fixture()
    try {
      await compensateFailure(f.store, f.task.id, async () => { throw new Error('interrupted') })
      if (mode === 'contract' || mode === 'failure-snapshot') {
        const current = f.store.get(f.task.id)
        if (mode === 'contract') current.writes![0]!.beforeContent = 'tampered'
        else current.compensation!.failureSnapshot.files[0]!.content = 'tampered'
        f.store.save(current, 'tampered')
        await assert.rejects(compensateFailure(f.store, f.task.id, f.apply))
      } else {
        chmodSync(join(f.workspace.cwd, 'a.txt'), 0o755)
        const result = await compensateFailure(f.store, f.task.id, f.apply)
        assert.equal(result.compensation?.items[0]?.state, 'blocked')
        assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'failed edit')
        assert.equal(statSync(join(f.workspace.cwd, 'a.txt')).mode & 0o777, 0o755)
      }
    } finally { f.close() }
  }
})

test('撤旨可恢复且保留状态；重复调用不再写文件，同任务并发补偿拒绝', async () => {
  const f = await fixture()
  try {
    const task = f.store.get(f.task.id)
    task.status = 'cancelled'
    delete task.attempts[0]!.error
    f.store.save(task, 'cancelled')
    const result = await compensateFailure(f.store, task.id, async (ws, item) => {
      await assert.rejects(compensateFailure(f.store, task.id, f.apply), /在途/)
      await f.apply(ws, item)
    })
    assert.equal(result.status, 'cancelled')
    assert.equal(result.compensation?.state, 'completed')
    let calls = 0
    const again = await compensateFailure(f.store, task.id, async () => { calls++ })
    assert.equal(calls, 0)
    assert.equal(again.revision, result.revision)
  } finally { f.close() }
})

test('intent 保存触发台账 CAS 冲突时不得启动 adapter', async () => {
  const f = await fixture()
  try {
    const save = f.store.save.bind(f.store)
    f.store.save = (task, kind, detail) => {
      if (kind === 'compensation-intent') save({ ...f.store.get(task.id), text: 'new task projection' }, 'concurrent')
      return save(task, kind, detail)
    }
    let calls = 0
    await assert.rejects(compensateFailure(f.store, f.task.id, async () => { calls++ }), /版本冲突/)
    assert.equal(calls, 0)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'failed edit')
    assert.equal(f.store.get(f.task.id).text, 'new task projection')
  } finally { f.close() }
})

test('adapter CAS 触发冲突与并发台账变更都不能完成或覆盖任务', async () => {
  for (const mode of ['file', 'task', 'intent']) {
    const f = await fixture()
    try {
      if (mode === 'intent') {
        const original = f.store.save.bind(f.store)
        f.store.save = (task, kind, detail) => {
          if (kind === 'compensation-intent') throw new Error('intent failed')
          return original(task, kind, detail)
        }
        await assert.rejects(compensateFailure(f.store, f.task.id, f.apply), /intent failed/)
        assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'failed edit')
      } else {
        const action = compensateFailure(f.store, f.task.id, async (ws, item) => {
          if (mode === 'file') {
            writeFileSync(join(ws.cwd, item.path), 'external during CAS')
            await f.apply(ws, item)
          } else {
            f.store.save({ ...f.store.get(f.task.id), text: 'concurrent' }, 'concurrent')
            await f.apply(ws, item)
          }
        })
        if (mode === 'task') {
          await assert.rejects(action, /版本|变化|归属/)
          assert.equal(f.store.get(f.task.id).text, 'concurrent')
        } else {
          const result = await action
          assert.equal(result.compensation?.state, 'unknown')
          assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'external during CAS')
        }
        assert.notEqual(f.store.get(f.task.id).compensation?.state, 'completed')
        assert.ok(f.store.get(f.task.id).workspaceLease)
      }
    } finally { f.close() }
  }
})

test('正式对账按沙箱恢复失败文件，确认完成后才释放租约', async () => {
  const f = await fixture(true)
  try {
    f.store.save({ ...f.store.get(f.task.id), activeAttempt: 'failed' }, 'inflight')
    const pipeline = new Pipeline(f.store, { writeEvidence: true,
      async run() { throw new Error('对账不得新派') },
      async reconcile() { return { termination: 'confirmed', detail: '精确终止' } },
    }, { allowedChecks: [] })
    const result = await pipeline.reconcile(f.task.id)
    assert.equal(result.compensation?.state, 'completed')
    assert.equal(result.workspaceLease, undefined)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'previous success')
    assert.equal(content(join(f.workspace.cwd, 'new.txt')), null)
    assert.deepEqual(result.artifacts, f.task.artifacts)
    assert.equal(result.workspaceAttributed, true)
  } finally { f.close() }
})

test('正式对账终止未知时不补偿，成功结果终止确认后不回退', async () => {
  for (const termination of ['unknown', 'confirmed'] as const) {
    const f = await fixture()
    try {
      const current = f.store.get(f.task.id)
      f.store.save({ ...current, rootId: 'root', activeAttempt: 'failed', attempts: current.attempts.map(a => ({
        ...a, childId: 'child', messageId: 'message', rootId: 'root',
      })) }, 'inflight')
      const pipeline = new Pipeline(f.store, { writeEvidence: true,
        async run() { throw new Error('对账不得新派') },
        async reconcile() { return { termination, detail: '精确结果',
          result: { childId: 'child', messageId: 'message', rootId: 'root', output: 'success', stopReason: 'completed' } } },
      }, { allowedChecks: [] })
      const result = await pipeline.reconcile(f.task.id)
      assert.equal(result.compensation, undefined)
      assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'failed edit')
      assert.equal(content(join(f.workspace.cwd, 'new.txt')), 'failed new')
      assert.equal(result.activeAttempt, termination === 'unknown' ? 'failed' : undefined)
      assert.equal(Boolean(result.workspaceLease), termination === 'unknown')
    } finally { f.close() }
  }
})

test('补偿未结的治理入口保持原合同与租约，原合同对账可恢复', async () => {
  const f = await fixture()
  try {
    const pending = await compensateFailure(f.store, f.task.id, async () => { throw new Error('interrupted') })
    const pipeline = new Pipeline(f.store, { writeEvidence: true,
      async run() { throw new Error('补偿不得新派') },
    }, { allowedChecks: [] })
    assert.throws(() => pipeline.resume(f.task.id), /补偿/)
    assert.throws(() => pipeline.updateCriteria(f.task.id, [], 'change'), /补偿/)
    assert.throws(() => pipeline.revise(f.task.id, pending.plan, 'change'), /补偿/)
    assert.throws(() => pipeline.expandBudget(f.task.id, 100, 100, 'change'), /补偿/)
    assert.equal(f.store.get(f.task.id).revision, pending.revision)
    const recovered = await pipeline.reconcile(f.task.id)
    assert.equal(recovered.compensation?.state, 'completed')
    assert.equal(recovered.workspaceLease, undefined)
  } finally { f.close() }
})

test('正式补偿发现外部变化保留租约与现场，不能绕过护栏', async () => {
  const f = await fixture()
  try {
    f.store.save({ ...f.store.get(f.task.id), activeAttempt: 'failed' }, 'inflight')
    writeFileSync(join(f.workspace.cwd, 'a.txt'), 'external')
    const pipeline = new Pipeline(f.store, { writeEvidence: true,
      async run() { throw new Error('不得新派') },
      async reconcile() { return { termination: 'confirmed', detail: '精确终止' } },
    }, { allowedChecks: [] })
    const result = await pipeline.reconcile(f.task.id)
    assert.equal(result.compensation?.state, 'blocked')
    assert.ok(result.workspaceLease)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'external')
    assert.throws(() => pipeline.resume(f.task.id), /补偿/)
  } finally { f.close() }
})

test('同文件规范化别名共用连续链，原始证据保留', async () => {
  const f = await fixture()
  try {
    const current = f.store.get(f.task.id)
    current.plan!.scope = ['./a.txt', './new.txt']
    current.writes![0]!.path = './a.txt'
    current.writes![2]!.path = './new.txt'
    f.store.save(current, 'aliases')
    const result = await compensateFailure(f.store, f.task.id, f.apply)
    assert.equal(result.compensation?.state, 'completed')
    assert.equal(result.compensation?.items.length, 2)
    assert.equal(result.writes![0]!.path, './a.txt')
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'original')
  } finally { f.close() }
})

test('未结补偿期间撤旨仍可按原合同恢复，不复活任务', async () => {
  const f = await fixture()
  try {
    const pending = await compensateFailure(f.store, f.task.id, async () => { throw new Error('interrupted') })
    const pipeline = new Pipeline(f.store, { writeEvidence: true,
      async run() { throw new Error('撤旨不得新派') },
    }, { allowedChecks: [] })
    await pipeline.stop(f.task.id, true)
    const recovered = await pipeline.reconcile(f.task.id)
    assert.equal(recovered.status, 'cancelled')
    assert.equal(recovered.compensation?.contractHash, pending.compensation?.contractHash)
    assert.equal(recovered.compensation?.state, 'completed')
    assert.equal(recovered.workspaceLease, undefined)
    assert.equal(recovered.delivery, undefined)
  } finally { f.close() }
})

test('新施工失败补偿归档旧合同，历史快照不覆盖', async () => {
  const f = await fixture()
  try {
    const first = await compensateFailure(f.store, f.task.id, f.apply)
    const archived = f.store.get(f.task.id).compensation
    const before = await capture(f.workspace.cwd, undefined, 'next')
    writeFileSync(join(f.workspace.cwd, 'a.txt'), 'next failure')
    f.store.save({ ...first, activeAttempt: 'next', attempts: [...first.attempts, {
      ...first.attempts[0]!, id: 'next', consumed: false, beforeSnapshot: before,
    }], writes: [...first.writes!, {
      id: 'next-write', attemptId: 'next', path: 'a.txt', at: new Date().toISOString(),
      beforeContent: 'original', beforeMode: statSync(join(f.workspace.cwd, 'a.txt')).mode & 0o777,
      afterMode: statSync(join(f.workspace.cwd, 'a.txt')).mode & 0o777,
      beforeHash: hash('original'), afterHash: hash('next failure')!, state: 'written',
    }] }, 'next-failure')
    const pipeline = new Pipeline(f.store, { writeEvidence: true,
      async run() { throw new Error('对账不得新派') },
      async reconcile() { return { termination: 'confirmed', detail: '精确终止' } },
    }, { allowedChecks: [] })
    const result = await pipeline.reconcile(f.task.id)
    assert.equal(result.compensation?.attemptId, 'next')
    assert.equal(result.compensation?.state, 'completed')
    assert.deepEqual(result.compensations, [archived])
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'original')
  } finally { f.close() }
})

test('补偿启动前写入证据未知也持久阻塞，治理与租约均不放行', async () => {
  const f = await fixture()
  try {
    const current = f.store.get(f.task.id)
    current.writes![0]!.state = 'unknown'
    f.store.save({ ...current, activeAttempt: 'failed' }, 'unknown-write')
    const pipeline = new Pipeline(f.store, { writeEvidence: true,
      async run() { throw new Error('不得新派') },
      async reconcile() { return { termination: 'confirmed', detail: '精确终止' } },
    }, { allowedChecks: [] })
    const result = await pipeline.reconcile(f.task.id)
    assert.equal(result.compensation, undefined)
    assert.equal(result.compensationBlock?.attemptId, 'failed')
    assert.ok(result.workspaceLease)
    assert.equal(content(join(f.workspace.cwd, 'a.txt')), 'failed edit')
    assert.throws(() => pipeline.resume(f.task.id), /补偿/)
    assert.throws(() => pipeline.updateCriteria(f.task.id, [], 'change'), /补偿/)
    assert.throws(() => pipeline.revise(f.task.id, result.plan, 'change'), /补偿/)
    assert.throws(() => pipeline.expandBudget(f.task.id, 100, 100, 'change'), /补偿/)
    const recovered = await pipeline.reconcile(f.task.id)
    assert.deepEqual(recovered.compensationBlock, result.compensationBlock)
    assert.ok(recovered.workspaceLease)
    assert.ok(statSync(join(f.task.cwd!, '.git/onenpc-workspace-lease/owner.json')).isFile())
  } finally { f.close() }
})

test('成功正文落盘后暂缓不把等待错误当施工失败，撤旨独立补偿', async () => {
  for (const cancel of [false, true]) {
    const f = await fixture()
    try {
      // 恢复开工原文，再通过正式派发回调模拟成功落盘与暂缓交错。
      await compensateFailure(f.store, f.task.id, f.apply)
      const current = f.store.get(f.task.id)
      const before = await capture(f.workspace.cwd, undefined, 'before')
      const task = f.store.save({ ...current, status: 'running', compensation: undefined }, 'running')
      const pipeline = new Pipeline(f.store, { writeEvidence: true,
        async run(input: RunInput) {
          writeFileSync(join(f.workspace.cwd, 'a.txt'), 'successful edit')
          const live = f.store.get(task.id)
          f.store.save({ ...live, writes: [...live.writes!, {
            id: 'successful-write', attemptId: input.attemptId, path: 'a.txt', at: new Date().toISOString(),
            beforeContent: 'original', beforeMode: statSync(join(f.workspace.cwd, 'a.txt')).mode & 0o777,
            afterMode: statSync(join(f.workspace.cwd, 'a.txt')).mode & 0o777,
            beforeHash: hash('original'), afterHash: hash('successful edit')!, state: 'written',
          }] }, 'written')
          const result = { childId: input.attemptId, output: 'completed', stopReason: 'completed' }
          input.onOutput(result)
          input.onTerminated!()
          await pipeline.stop(task.id, cancel)
          return result
        },
      }, { allowedChecks: [] })
      const internal = pipeline as unknown as {
        call(task: Task, role: 'work', prompt: string, signal: AbortSignal, cwd?: string, version?: string, scope?: string[], before?: Artifact): Promise<RunResult>
        compensate(id: string): Promise<Task>
      }
      await assert.rejects(internal.call(task, 'work', 'edit', new AbortController().signal, f.workspace.cwd, undefined, ['a.txt'], before), /停办/)
      const result = await internal.compensate(task.id)
      assert.equal(result.attempts.at(-1)?.stopReason, 'completed')
      assert.equal(result.attempts.at(-1)?.termination, 'confirmed')
      assert.equal(content(join(f.workspace.cwd, 'a.txt')), cancel ? 'original' : 'successful edit')
      assert.equal(result.compensation?.state, cancel ? 'completed' : undefined)
      assert.equal(result.status, cancel ? 'cancelled' : 'stopped')
      assert.equal(result.delivery, undefined)
    } finally { f.close() }
  }
})

test('恢复投影显式选择结果字段，不允许额外字段覆盖执行身份', async () => {
  const f = await fixture()
  try {
    const current = f.store.get(f.task.id)
    f.store.save({ ...current, rootId: 'root', activeAttempt: 'failed',
      attempts: current.attempts.map(a => ({ ...a, childId: 'child', rootId: 'root' })) }, 'inflight')
    const pipeline = new Pipeline(f.store, {
      async run() { throw new Error('不得新派') },
      async reconcile() { return { termination: 'confirmed', detail: 'result',
        result: { childId: 'child', rootId: 'root', output: 'saved', stopReason: 'completed', id: 'other', role: 'plan' } as RunResult } },
    }, { allowedChecks: [] })
    const result = await pipeline.reconcile(f.task.id)
    assert.equal(result.attempts[0]?.id, 'failed')
    assert.equal(result.attempts[0]?.role, 'work')
    assert.equal(result.attempts[0]?.output, 'saved')
  } finally { f.close() }
})
