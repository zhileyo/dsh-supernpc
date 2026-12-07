import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, renameSync, symlinkSync, rmSync, chmodSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { HarnessRunner, capabilityProfile } from '../src/host.ts'
import type { RunInput } from '../src/pipeline.ts'
import { fixtureAgent } from './fixture-permissions.ts'

for (const replacement of ['regular-file', 'file-symlink', 'ancestor-symlink', 'root-symlink', 'mode-only'] as const) {
  test(`write-intended 持久化后确定性替换 ${replacement}，外部不改且写记录 unknown`, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-host-files-')))
    const cwd = join(home, 'work')
    const outside = join(home, 'outside')
    mkdirSync(join(cwd, 'src'), { recursive: true })
    mkdirSync(outside)
    mkdirSync(join(outside, 'src'))
    writeFileSync(join(cwd, 'src/file.txt'), '原文')
    // 外部正文与读前哈希相同，不能仅靠内容 CAS 挡住越界。
    writeFileSync(join(outside, 'file.txt'), '原文')
    writeFileSync(join(outside, 'src/file.txt'), '原文')
    const store = new Store(join(home, 'data'))
    const save = store.save.bind(store)
    let replaced = false
    store.save = (...args: Parameters<Store['save']>) => {
      const saved = save(...args)
      if (args[1] === 'write-intended') {
        assert.equal(replaced, false)
        assert.equal(store.get(args[0].id).writes!.at(-1)!.state, 'intended')
        replaced = true
        if (replacement === 'mode-only') {
          chmodSync(join(cwd, 'src/file.txt'), 0o755)
        } else if (replacement === 'regular-file') {
          renameSync(join(cwd, 'src/file.txt'), join(cwd, 'src/original.txt'))
          writeFileSync(join(cwd, 'src/file.txt'), '他人新版')
        } else if (replacement === 'file-symlink') {
          renameSync(join(cwd, 'src/file.txt'), join(cwd, 'src/original.txt'))
          symlinkSync(join(outside, 'file.txt'), join(cwd, 'src/file.txt'))
        } else if (replacement === 'ancestor-symlink') {
          renameSync(join(cwd, 'src'), join(cwd, 'original-src'))
          symlinkSync(outside, join(cwd, 'src'))
        } else {
          renameSync(cwd, join(home, 'original-work'))
          symlinkSync(outside, cwd)
        }
      }
      return saved
    }
    let created!: (payload: any) => Promise<void>
    const signal = new AbortController().signal
    const source = fixtureAgent('source', cwd, { provider: 'test', model: 'test' })
    const root = fixtureAgent('root', cwd)
    const ctx = {
      on(name: string, callback: typeof created) { if (name === 'agent/created') created = callback },
      llm: { listProviders: () => [{ id: 'test' }] },
      sessionController: { resolveAgent: async () => ({ agent: source }) },
      agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
      subagents: {
        getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
        startActivation: async (spec: any) => {
          const registered = new Map<string, any>()
          await created({ agent: { id: spec.childId, ctx: { on() {}, tools: {
            guard() {}, register(tool: any) { registered.set(tool.name, tool) },
          } } } })
          await assert.rejects(registered.get('npc_write').execute({ path: 'src/file.txt', content: '不得落盘' }, { signal }),
            /边界|普通|链接|版本|变化/)
          return { childId: spec.childId, result: Promise.resolve({
            output: [{ type: 'text', text: '写入已拒绝' }], stopReason: 'completed',
          }), dispose: async () => {} }
        },
      },
    } as unknown as Context
    const runner = new HarnessRunner(ctx, store)
    try {
      const task = store.intake({ source: replacement, text: '范围替换测试', sessionId: 'source', cwd })
      await runner.run({ taskId: task.id, attemptId: replacement, role: 'work', prompt: '施工',
        cwd, scope: ['src/'], budget: 1, signal, onStep() {}, onAccepted() {}, onOutput() {} })
      assert.equal(replaced, true)
      assert.equal(readFileSync(join(outside, 'file.txt'), 'utf8'), '原文')
      assert.equal(readFileSync(join(outside, 'src/file.txt'), 'utf8'), '原文')
      assert.equal(readFileSync(join(cwd, 'src/file.txt'), 'utf8'), replacement === 'regular-file' ? '他人新版' : '原文')
      const writes = store.get(task.id).writes!
      assert.equal(writes.length, 1)
      assert.equal(writes[0].path, 'src/file.txt')
      assert.equal(writes[0].state, 'unknown')
      assert.equal(writes[0].beforeContent, '原文')
      if (replacement === 'mode-only') assert.equal(statSync(join(cwd, 'src/file.txt')).mode & 0o777, 0o755)
    } finally { await runner.dispose(); store.close(); rmSync(home, { recursive: true, force: true }) }
  })
}

async function withTools(role: string, exercise: (tools: Map<string, any>, guard: (exec: { name: string }) => unknown,
  store: Store, input: RunInput) => Promise<void>, extra: Partial<RunInput> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-host-capabilities-')))
  const cwd = join(home, 'work')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'file.txt'), '原文', { mode: 0o755 })
  const store = new Store(join(home, 'data'))
  const task = store.intake({ source: role, text: '能力测试', sessionId: 'source', cwd })
  const input: RunInput = { taskId: task.id, attemptId: role, role: role as RunInput['role'], prompt: '测试',
    cwd, scope: ['file.txt'], budget: 1, signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {}, ...extra }
  let created!: (payload: any) => Promise<void>
  const source = fixtureAgent('source', cwd, { provider: 'test', model: 'test' })
  const root = fixtureAgent('root', cwd)
  const ctx = {
    on(name: string, callback: typeof created) { if (name === 'agent/created') created = callback },
    llm: { listProviders: () => [{ id: 'test' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async (spec: any) => {
        const tools = new Map<string, any>()
        let guard!: (exec: { name: string }) => unknown
        await created({ agent: { id: spec.childId, ctx: { on() {}, tools: {
          guard(callback: typeof guard) { guard = callback }, register(tool: any) { tools.set(tool.name, tool) },
        } } } })
        await exercise(tools, guard, store, input)
        return { childId: spec.childId, result: Promise.resolve({ output: [{ type: 'text', text: '测试完成' }],
          stopReason: 'completed' }), dispose: async () => {} }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try { await runner.run(input) }
  finally { await runner.dispose(); store.close(); rmSync(home, { recursive: true, force: true }) }
}

test('工部删除保存原文及模式链，重建正文另留写入记录', async () => {
  await withTools('work', async (tools, guard, store, input) => {
    assert.ok(tools.has('npc_delete'))
    assert.equal(guard({ name: 'npc_delete' }), undefined)
    await tools.get('npc_delete').execute({ path: 'file.txt' }, { signal: input.signal })
    assert.throws(() => readFileSync(join(input.cwd!, 'file.txt')), /ENOENT/)
    assert.equal(store.get(input.taskId).writes?.[0]?.afterHash, 'npc:deleted:v1')
    await tools.get('npc_write').execute({ path: 'file.txt', content: '施工正文' }, { signal: input.signal })
    const writes = store.get(input.taskId).writes!
    assert.equal(writes.length, 2)
    assert.equal(writes[0].state, 'written')
    assert.equal(writes[0].beforeContent, '原文')
    assert.equal(writes[0].beforeMode, 0o755)
    assert.equal(writes[1].beforeHash, null)
    assert.equal(statSync(join(input.cwd!, 'file.txt')).mode & 0o777, 0o600)
  })
})

test('SDK 显式调查、自测和来源工具可调用，自测在途仍禁止施工写入', async () => {
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  let checks = 0, fetches = 0
  await withTools('work', async (tools, guard, _store, input) => {
    for (const name of ['npc_read', 'npc_list', 'npc_search', 'npc_exec', 'npc_fetch']) {
      assert.ok(tools.has(name), name)
      assert.equal(guard({ name }), undefined)
    }
    assert.match(await tools.get('npc_list').execute({ path: '.' }, { signal: input.signal }), /file.txt/)
    const check = tools.get('npc_exec').execute({ command: 'node', args: ['check.js'] }, { signal: input.signal })
    await assert.rejects(tools.get('npc_write').execute({ path: 'file.txt', content: '并发写入' }, { signal: input.signal }), /自测|验证/)
    finish()
    assert.equal(await check, '[]')
    assert.equal(await tools.get('npc_fetch').execute({ urls: ['https://example.com'] }, { signal: input.signal }), '[]')
    assert.equal(checks, 1)
    assert.equal(fetches, 1)
    assert.equal(readFileSync(join(input.cwd!, 'file.txt'), 'utf8'), '原文')
  }, {
    inspect: true,
    executeCheck: async () => { checks++; await waiting; return [] },
    fetchSources: async () => { fetches++; return [] },
  })
})

for (const role of ['plan', 'answer', 'review', 'gate', 'research', 'governance', 'audit', 'knowledge', 'future-role']) {
  test(`能力档 ${role} 不自动取得施工、shell、network 或安装权限`, async () => {
    await withTools(role, async (tools, guard) => {
      assert.deepEqual([...tools.keys()], ['review', 'gate', 'research', 'governance', 'audit', 'knowledge'].includes(role) ? ['npc_read'] : [])
      if (tools.has('npc_read')) {
        assert.equal(guard({ name: 'npc_read' }), undefined)
        assert.equal(await tools.get('npc_read').execute({ path: 'file.txt' }, { signal: new AbortController().signal }), '原文')
        await assert.rejects(tools.get('npc_read').execute({ path: 'outside.txt' },
          { signal: new AbortController().signal }), /范围/)
      }
      for (const name of ['npc_write', 'npc_delete', 'shell', 'exec', 'network', 'fetch', 'npm_install']) {
        assert.match(String(guard({ name })), /未获工具授权/)
      }
      assert.equal(guard({ name: 'structured_output' }), role === 'answer' || role === 'future-role' ? '该角色未获工具授权：structured_output' : undefined)
    })
  })
}

test('能力档显式声明范围、只读及工作工具，删除接通状态不可误报', () => {
  const get = capabilityProfile
  const scope = ['file.txt']
  const work = get({ role: 'work', cwd: '/work', scope })
  assert.deepEqual(work.scope, scope)
  scope.push('outside.txt')
  assert.deepEqual(work.scope, ['file.txt'])
  assert.equal(work.readonly, false)
  assert.deepEqual(work.worktools, ['npc_write', 'npc_delete'])
  assert.equal(work.deletion, 'cas')
  assert.equal(work.shell, false)
  assert.equal(work.network, false)
  assert.equal(work.dependencyInstall, false)
  assert.equal(get({ role: 'work', scope: ['file.txt'] }).readonly, true)
  assert.deepEqual(get({ role: 'unknown', cwd: '/work', scope: ['file.txt'] }).worktools, [])
})
