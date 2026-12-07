import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { WriteRecord } from '../src/domain.ts'
import type { RunInput } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { HarnessRunner } from '../src/host.ts'
import { capture } from '../src/evidence.ts'
import { claimWorkspace, createTaskWorkspace, git } from '../src/workspace.ts'
import { deletedFileHash, scopedFile } from '../src/scoped-files.ts'
import { compensateFailure } from '../src/compensation.ts'

const hash = (text: string | null) => text === null ? null : createHash('sha256').update(text).digest('hex')
async function fixture(originalMode = 0o600) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'npc-flow-mode-')))
  const source = join(root, 'source')
  mkdirSync(source)
  await git(source, ['init', '--quiet', '--template='])
  const store = new Store(join(root, 'data'))
  const initial = store.intake({ source: root, sessionId: 'mode', text: 'restore', cwd: source })
  const lease = await claimWorkspace(source, initial.id, 'mode-token')
  const workspace = await createTaskWorkspace({ source, cwd: join(root, 'work', 'repo'),
    taskId: initial.id, token: lease.token, base: null, state: 'reserved' })
  const signal = new AbortController().signal
  const request = { cwd: workspace.cwd, scope: ['a.txt', 'new.txt'], signal }
  await scopedFile({ ...request, action: 'write', path: 'a.txt', content: 'original', expectedHash: null })
  chmodSync(join(workspace.cwd, 'a.txt'), originalMode)
  const beforeSnapshot = await capture(workspace.cwd, undefined, 'failed')
  const writes: WriteRecord[] = []
  const write = async (path: string, content: string | null) => {
    const before = await scopedFile({ ...request, action: 'read', path })
    const after = await scopedFile({ ...request, path, action: content === null ? 'delete' : 'write',
      ...(content === null ? {} : { content }), expectedHash: hash(before.content), expectedMode: before.mode })
    writes.push({ id: `write-${writes.length}`, attemptId: 'failed', path, at: new Date().toISOString(),
      beforeHash: hash(before.content), beforeContent: before.content, beforeMode: before.mode,
      afterHash: content === null ? deletedFileHash : hash(content)!, afterMode: after.content === null ? null : after.mode,
      state: 'written' })
  }
  await write('a.txt', 'intermediate')
  await write('a.txt', 'failed edit')
  await write('new.txt', 'failed new')
  const task = store.save({ ...initial, status: 'stopped', workspace, workspaceLease: lease,
    workspaceToken: lease.token, activeAttempt: 'failed',
    plan: { kind: 'change', factors: {}, scope: request.scope, criteria: [], checks: [] },
    attempts: [{ id: 'failed', role: 'work', round: 1, input: '', startAt: new Date().toISOString(),
      state: 'unknown', error: 'failed', cwd: workspace.cwd, beforeSnapshot }], writes }, 'fixture')
  const pipeline = new Pipeline(store, { writeEvidence: true,
    async run() { throw new Error('对账不得派发') },
    async reconcile() { return { termination: 'confirmed', detail: '夹具精确释放，仅文件恢复使用真实沙箱' } },
  }, { allowedChecks: [] })
  const persist = () => store.save({ ...store.get(task.id), writes }, 'fixture-writes')
  return { root, store, task, workspace, pipeline, writes, write, persist }
}

for (const path of ['a.txt', 'new.txt']) {
  test(`正式对账保护 ${path} 失败正文上的外部 chmod，固定末态并保留租约`, async () => {
    const f = await fixture()
    try {
      const full = join(f.workspace.cwd, path)
      const failed = readFileSync(full, 'utf8')
      chmodSync(full, 0o755)
      const result = await f.pipeline.reconcile(f.task.id)
      assert.equal(result.compensation?.state, 'blocked')
      assert.equal(result.compensation?.items.find(item => item.path === path)?.expectedMode, 0o600)
      assert.equal(readFileSync(full, 'utf8'), failed)
      assert.equal(statSync(full).mode & 0o777, 0o755)
      assert.equal(result.workspaceAttributed, false)
      assert.ok(result.workspaceLease)
      assert.throws(() => f.pipeline.resume(f.task.id), /补偿/)
    } finally { f.store.close() }
  })
}

for (const operation of ['write', 'delete', 'delete-recreate', 'create-delete'] as const) {
  test(`正式对账 ${operation} 正常恢复正文与模式，真实 Seatbelt 完成后释放`, async () => {
    const originalMode = operation === 'delete-recreate' ? 0o755 : 0o600
    const f = await fixture(originalMode)
    try {
      if (operation === 'delete' || operation === 'delete-recreate') await f.write('a.txt', null)
      if (operation === 'delete-recreate') await f.write('a.txt', 'recreated')
      if (operation === 'create-delete') await f.write('new.txt', null)
      f.persist()
      const result = await f.pipeline.reconcile(f.task.id)
      assert.equal(result.compensation?.state, 'completed')
      assert.equal(readFileSync(join(f.workspace.cwd, 'a.txt'), 'utf8'), 'original')
      assert.equal(statSync(join(f.workspace.cwd, 'a.txt')).mode & 0o777, originalMode)
      assert.equal(existsSync(join(f.workspace.cwd, 'new.txt')), false)
      assert.equal(result.workspaceAttributed, true)
      assert.equal(result.workspaceLease, undefined)
    } finally { f.store.close() }
  })
}

for (const invalid of ['legacy-after', 'legacy-before', 'chain-mode', 'chain-content', 'delete-mode', 'missing-delete-mode'] as const) {
  test(`正式对账拒绝 ${invalid} 缺失或不连续证据，不猜测历史模式`, async () => {
    const f = await fixture()
    try {
      if (invalid === 'legacy-after') delete f.writes[0]!.afterMode
      if (invalid === 'legacy-before') delete f.writes[1]!.beforeMode
      if (invalid === 'chain-mode') f.writes[1]!.beforeMode = 0o755
      if (invalid === 'chain-content') f.writes[1]!.beforeContent = 'wrong'
      if (invalid === 'delete-mode' || invalid === 'missing-delete-mode') {
        await f.write('new.txt', null)
        if (invalid === 'delete-mode') f.writes.at(-1)!.afterMode = 0o600
        else delete f.writes.at(-1)!.afterMode
      }
      f.persist()
      const result = await f.pipeline.reconcile(f.task.id)
      assert.ok(result.compensationBlock)
      assert.equal(result.compensation, undefined)
      assert.ok(result.workspaceLease)
      assert.equal(readFileSync(join(f.workspace.cwd, 'a.txt'), 'utf8'), 'failed edit')
      assert.throws(() => f.pipeline.resume(f.task.id), /补偿/)
    } finally { f.store.close() }
  })
}

test('持久补偿的 expectedMode 改写不能重新授权现场', async () => {
  const f = await fixture()
  try {
    const task = f.store.get(f.task.id)
    f.store.save({ ...task, activeAttempt: undefined, attempts: task.attempts.map(a => ({
      ...a, state: 'settled', termination: 'confirmed', endAt: new Date().toISOString(),
    })) }, 'settled')
    await compensateFailure(f.store, f.task.id, async () => { throw new Error('interrupted') })
    const current = f.store.get(f.task.id)
    assert.equal(current.compensation?.state, 'unknown')
    current.compensation!.items[0]!.expectedMode = 0o755
    f.store.save(current, 'tampered')
    await assert.rejects(compensateFailure(f.store, f.task.id, async () => {
      throw new Error('不得调用 adapter')
    }), /租约|合同|归属/)
  } finally { f.store.close() }
})

test('真实 npc_write/npc_delete 仅从可信沙箱成功响应持久化 afterMode 与明确缺失', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'npc-flow-host-mode-')))
  const cwd = join(root, 'work')
  mkdirSync(cwd)
  const store = new Store(join(root, 'data'))
  const task = store.intake({ source: root, text: 'mode', sessionId: 'source', cwd })
  const runner = new HarnessRunner({ on() {} } as unknown as Context, store)
  type Tool = { name: string; execute: (args: { path: string; content?: string }, exec: { signal: AbortSignal }) => Promise<unknown> }
  const tools = new Map<string, Tool>()
  const input: RunInput = { taskId: task.id, attemptId: 'failed', role: 'work', prompt: 'mode',
    cwd, scope: ['a.txt'], budget: 1, signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {} }
  const boundary = runner as unknown as { installBoundary: (agent: unknown, input: RunInput) => void }
  boundary.installBoundary({ ctx: { on() {}, tools: { guard() {}, register(tool: Tool) { tools.set(tool.name, tool) } } } }, input)
  try {
    await tools.get('npc_write')!.execute({ path: 'a.txt', content: 'new' }, { signal: input.signal })
    chmodSync(join(cwd, 'a.txt'), 0o755)
    await tools.get('npc_write')!.execute({ path: 'a.txt', content: 'changed' }, { signal: input.signal })
    await tools.get('npc_delete')!.execute({ path: 'a.txt' }, { signal: input.signal })
    const writes = store.get(task.id).writes!
    assert.deepEqual(writes.map(w => w.afterMode), [0o600, 0o755, null])
    assert.deepEqual(writes.map(w => w.state), ['written', 'written', 'written'])
  } finally { await runner.dispose(); store.close() }
})
