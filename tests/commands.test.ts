import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'
import { officialRoles } from '../src/role-config.ts'

type Result = { kind: string; text: string }
type Handler = (input: { agent: unknown; rawInput: string; commandId?: string }) => Promise<Result>

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'npc-commands-'))
  const handlers = new Map<string, Handler>()
  const streamRequests: any[] = []
  let dispose: (() => Promise<void>) | undefined
  let stream: () => AsyncGenerator<unknown> = async function* () { yield { type: 'text-delta', text: '亲奏' } }
  let resolveSource: () => Promise<unknown> = async () => ({ agent: { model: { current: () => ({ provider: 'p', model: 'm' }) } } })
  let resolveModel = async (_provider: string, model: string): Promise<unknown> => {
    if (model === 'invalid') throw new Error('模型不可用')
    return { id: model }
  }
  const ctx = {
    commands: { register: (spec: { name: string; handler: Handler }) => handlers.set(spec.name, spec.handler) },
    on: () => {},
    effect: (factory: () => () => Promise<void>) => { dispose = factory() },
    logger: () => ({ error: () => {} }),
    llm: { listProviders: () => [{ id: 'p', name: '提供方' }], stream: (request: unknown) => { streamRequests.push(request); return stream() },
      listModels: async () => [{ id: 'm' }],
      resolveModelInfo: (provider: string, model: string) => resolveModel(provider, model) },
    sessionController: { resolveAgent: () => resolveSource() },
  }
  apply(ctx as unknown as Context, { dataDir: dir })
  const command = async (name: string, rawInput: string, sessionId = 's1') => {
    const handler = handlers.get(name)
    assert.ok(handler, `命令 ${name} 应注册`)
    return handler({ agent: { id: sessionId, session: { header: {} }, model: { current: () => ({ provider: 'p', model: 'm' }) } }, rawInput, commandId: crypto.randomUUID() })
  }
  return {
    command, streamRequests, setStream: (fn: typeof stream) => { stream = fn },
    setResolve: (fn: typeof resolveSource) => { resolveSource = fn },
    setModelResolve: (fn: typeof resolveModel) => { resolveModel = fn },
    async cleanup() { await dispose?.(); rmSync(dir, { recursive: true, force: true }) },
  }
}
test('官方角色命令读真实目录，拒绝不可用模型，保存与恢复仅作用于当前会话', async () => {
  const h = harness()
  try {
    const read = JSON.parse((await h.command('npc-board', 'role-config {"roleId":"中书令"}')).text)
    assert.equal(read.config.customized, false)
    assert.deepEqual(read.sourceModel, { provider: 'p', model: 'm' })
    assert.equal(read.models[0].id, 'm')
    const fields = { name: '承旨官', duty: '统筹', description: '核对原旨', instructions: '逐项核查'.repeat(2000),
      prompt: '完整规程\n'.repeat(20000), model: { provider: 'p', model: 'invalid' } }
    const save = (revision: number, value: unknown) => `save-role-config ${JSON.stringify({ roleId: '中书令', expectedRevision: revision, fields: value })}`
    assert.equal((await h.command('npc-board', save(0, fields))).kind, 'error')
    fields.model.model = 'm'
    const saved = JSON.parse((await h.command('npc-board', save(0, fields))).text)
    assert.equal(saved.config.revision, 1)
    assert.equal(saved.config.name, '承旨官')
    assert.equal(saved.config.instructions, fields.instructions)
    assert.equal(saved.config.prompt, fields.prompt)
    assert.equal((await h.command('npc-board', save(0, fields))).kind, 'error')
    const other = JSON.parse((await h.command('npc-board', 'role-config {"roleId":"中书令"}', 's2')).text)
    assert.equal(other.config.customized, false)
    const reset = JSON.parse((await h.command('npc-board', save(1, null))).text)
    assert.equal(reset.config.customized, false)
  } finally { await h.cleanup() }
})

test('官方下旨入口接受超过原2000字上限的旨意并完整留档', async () => {
  const h = harness()
  try {
    const text = '完整旨意\n'.repeat(1000)
    const received = await h.command('npc-board', `create ${JSON.stringify({ role: '中书令', text })}`)
    assert.equal(received.kind, 'success')
    const id = received.text.match(/[0-9a-f-]{36}/i)![0]
    const exported = JSON.parse((await h.command('npc-board', `export ${id}`)).text)
    assert.equal(exported.task.text, text.trim())
  } finally { await h.cleanup() }
})

test('模型元数据解析忽略取消时保留在途互斥，原解析结束后不启动模型流', async () => {
  const h = harness()
  try {
    await h.command('npc-court', 'start {"title":"元数据取消","officials":["zhongshu","menxia"]}')
    let finish!: (value: unknown) => void
    let entered!: () => void
    const ready = new Promise<void>(r => { entered = r })
    h.setModelResolve(() => { entered(); return new Promise(r => { finish = r }) })
    await h.command('npc-court', 'auto')
    await ready
    await h.command('npc-court', 'cancel')
    await new Promise<void>(r => setImmediate(r))
    assert.equal((await h.command('npc-court', 'auto')).kind, 'error')
    assert.equal(JSON.parse((await h.command('npc-court', 'view')).text).court.session.execution.status, 'cancelling')
    finish({ id: 'm' })
    await new Promise<void>(r => setImmediate(r))
    assert.equal(h.streamRequests.length, 0)
    assert.equal(JSON.parse((await h.command('npc-court', 'view')).text).court.session.execution.status, 'idle')
  } finally { await h.cleanup() }
})
test('官方成效查询按来源会话受理批次读取，拒绝非法窗口', async () => {
  const h = harness()
  try {
    const reply = await h.command('npc-board', 'metrics')
    assert.equal(reply.kind, 'success')
    const metrics = JSON.parse(reply.text)
    assert.equal(metrics.sessionId, 's1')
    assert.equal(metrics.counts.received, 0)
    assert.equal(metrics.rates.automaticDelivery.value, null)
    const foreign = JSON.parse((await h.command('npc-board', 'metrics', 's2')).text)
    assert.equal(foreign.sessionId, 's2')
    assert.equal((await h.command('npc-board', 'metrics {"from":"invalid"}')).kind, 'error')
  } finally { await h.cleanup() }
})

test('看板下旨使用独立来源标记并进入自动流水线', async () => {
  const h = harness()
  try {
    const result = await h.command('npc-board', 'create {"role":"中书令","text":"完整回答"}')
    assert.equal(result.kind, 'success')
    const tasks = JSON.parse((await h.command('npc-board', 'list')).text)
    assert.equal(tasks.length, 1)
    assert.match(tasks[0].source, /^board:s1:/)
    assert.notEqual(tasks[0].status, 'delivered')
    assert.equal((await h.command('npc-board', 'create {"role":"未知官","text":"完整回答"}')).kind, 'error')
  } finally { await h.cleanup() }
})

test('看板下旨保存自定义品级，旧改级命令受理后明确拒绝且不改台账', async () => {
  const h = harness()
  try {
    assert.equal((await h.command('npc-board', 'create {"role":"中书令","text":"修改文件","requestedGrade":"M"}')).kind, 'success')
    const tasks = JSON.parse((await h.command('npc-board', 'list')).text)
    assert.equal(tasks[0].requestedGrade, 'M')
    const decision = await h.command('npc-board', `grade ${tasks[0].id} {"grade":"XL","reason":"中途修改","expectedRevision":${tasks[0].revision}}`)
    assert.equal(decision.kind, 'error')
    assert.match(decision.text, /下旨|人工改级/)
    const before = tasks.length
    assert.equal((await h.command('npc-board', 'create {"role":"中书令","text":"非法品级","requestedGrade":"bad"}')).kind, 'error')
    assert.equal(JSON.parse((await h.command('npc-board', 'list')).text).length, before)
  } finally { await h.cleanup() }
})

test('全部百官委托受理，能力检查反映当前来源模型而非固定值', async () => {
  const h = harness()
  try {
    for (const role of officialRoles) {
      assert.equal((await h.command('npc-board', `create ${JSON.stringify({ role: role.id, text: '核对原旨' })}`)).kind, 'success')
    }
    const tasks = JSON.parse((await h.command('npc-board', 'list')).text)
    assert.deepEqual(new Set(tasks.map((task: { preferredRole: string }) => task.preferredRole)), new Set(officialRoles.map(r => r.id)))
    const ready = JSON.parse((await h.command('npc-board', 'context')).text).settings
    assert.equal(ready.model, true)
    assert.deepEqual(ready.sourceModel, { provider: 'p', model: 'm' })
    assert.equal(ready.agents, false)
    h.setModelResolve(async () => { throw new Error('模型不可用') })
    const unavailable = JSON.parse((await h.command('npc-board', 'context')).text).settings
    assert.equal(unavailable.model, false)
    assert.match(unavailable.modelWarning, /模型不可用/)
  } finally { await h.cleanup() }
})

test('朝议来源会话隔离，指定不存在或他人场次不能误操作最后一场', async () => {
  const h = harness()
  try {
    const start = await h.command('npc-court', 'start {"title":"甲议题","officials":["zhongshu","menxia"]}')
    const id = JSON.parse(start.text).court.session.id
    const other = await h.command('npc-court', 'view', 's2')
    assert.equal(JSON.parse(other.text).court.sessions.length, 0)
    assert.equal(JSON.parse(other.text).court.session, null)
    assert.equal((await h.command('npc-court', `view {"sessionId":"${id}"}`, 's2')).kind, 'error')
    assert.equal((await h.command('npc-court', 'view {"sessionId":"不存在"}')).kind, 'error')
    assert.equal((await h.command('npc-court', `say {"sessionId":"${id}","text":"跨会话"}`, 's2')).kind, 'error')
    assert.equal((await h.command('npc-court', 'say {"sessionId":"不存在","text":"误操作"}')).kind, 'error')
    const view = JSON.parse((await h.command('npc-court', 'view')).text).court
    assert.equal(view.session.emperorNotes.length, 0)
    assert.equal((await h.command('npc-court', 'start {"title":"重复开殿"}')).kind, 'error')
  } finally { await h.cleanup() }
})

test('朝议官方命令使用冻结百官模型与偏好，后台返回后自动到待散朝', async () => {
  const h = harness()
  try {
    const fields = { name: '策士', duty: '规划', description: '先核查', instructions: '优先核查来源',
      prompt: '\n  完整规程\n' + '逐条核查来源\n'.repeat(1000) + '  尾部\n',
      model: { provider: 'p', model: 'custom' } }
    await h.command('npc-board', `save-role-config ${JSON.stringify({ roleId: '中书令', fields, expectedRevision: 0 })}`)
    const started = JSON.parse((await h.command('npc-court', 'start {"title":"后台议事","officials":["zhongshu","menxia"],"maxRounds":1}')).text)
    assert.equal(started.court.roster.find((o: any) => o.id === 'zhongshu').name, '策士')
    await h.command('npc-board', `save-role-config ${JSON.stringify({ roleId: '中书令', fields: null, expectedRevision: 1 })}`)
    const auto = await h.command('npc-court', 'auto')
    assert.equal(auto.kind, 'success')
    for (let i = 0; i < 4; i++) await new Promise<void>(r => setImmediate(r))
    const view = JSON.parse((await h.command('npc-court', 'view')).text).court
    assert.equal(view.session.phase, 'ready')
    assert.equal(view.session.statements.length, 2)
    assert.equal(view.session.summary, null)
    assert.equal(h.streamRequests[0].model, 'custom')
    assert.equal(h.streamRequests[1].model, 'm')
    assert.match(h.streamRequests[0].system, /优先核查来源/)
    assert.ok(h.streamRequests[0].system.includes(fields.prompt))
  } finally { await h.cleanup() }
})

test('宿主命令取消悬挂模型后立即响应，实际结束前拒绝续议且晚到不入卷', async () => {
  const h = harness()
  try {
    await h.command('npc-court', 'start {"title":"取消","officials":["zhongshu","menxia"]}')
    let release!: () => void
    let entered!: () => void
    const ready = new Promise<void>(r => { entered = r })
    h.setStream(async function* () {
      entered()
      await new Promise<void>(r => { release = r })
      yield { type: 'text-delta', text: '迟到奏对' }
    })
    await h.command('npc-court', 'auto')
    await ready
    const cancelled = JSON.parse((await h.command('npc-court', 'cancel')).text)
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.court.session.execution.status, 'cancelling')
    assert.equal(h.streamRequests[0].signal.aborted, true)
    assert.equal((await h.command('npc-court', 'auto')).kind, 'error')
    release()
    await new Promise<void>(r => setImmediate(r))
    const after = JSON.parse((await h.command('npc-court', 'view')).text).court.session
    assert.equal(after.execution.status, 'idle')
    assert.equal(after.statements.length, 0)
  } finally { await h.cleanup() }
})

test('指定历史场次只读原文，不切换最新朝议或改写台账', async () => {
  const h = harness()
  try {
    const start = JSON.parse((await h.command('npc-court', 'start {"title":"原场议题","officials":["zhongshu","menxia"]}')).text).court.session
    await h.command('npc-court', 'say {"text":"原场上谕"}')
    await h.command('npc-court', 'conclude')
    const original = JSON.parse((await h.command('npc-court', `view {"sessionId":"${start.id}"}`)).text)
    assert.equal(original.session.emperorNotes[0].text, '原场上谕')
    assert.equal(original.court, undefined)
    await h.command('npc-court', 'start {"title":"最新议题","officials":["taishi","hanlin"]}')
    const before = JSON.parse((await h.command('npc-court', 'view')).text)
    assert.deepEqual(JSON.parse((await h.command('npc-court', `view {"sessionId":"${start.id}"}`)).text), original)
    const after = JSON.parse((await h.command('npc-court', 'view')).text)
    assert.deepEqual(after.court.session, before.court.session)
    assert.deepEqual(after.court.sessions, before.court.sessions)
    assert.equal(before.court.session.topic.title, '最新议题')
  } finally { await h.cleanup() }
})

test('朝议在模型奏对期间保留上谕，空模型纪要标为本地归拢', async () => {
  const h = harness()
  try {
    await h.command('npc-court', 'start {"title":"并发议题","officials":["zhongshu","menxia"]}')
    let release: (() => void) | undefined
    let entered: (() => void) | undefined
    const ready = new Promise<void>(resolve => { entered = resolve })
    h.setStream(async function* () {
      entered?.()
      await new Promise<void>(resolve => { release = resolve })
      yield { type: 'text-delta', text: '亲奏' }
    })
    const advancing = h.command('npc-court', 'advance')
    await ready
    const concurrent = await h.command('npc-court', 'say {"text":"插话"}')
    release?.()
    assert.equal((await advancing).kind, 'success')
    assert.equal(concurrent.kind, 'success')
    const view = JSON.parse((await h.command('npc-court', 'view')).text).court
    assert.equal(view.session.statements.length, 1)
    assert.equal(view.session.emperorNotes[0].text, '插话')
    h.setStream(async function* () {})
    const result = JSON.parse((await h.command('npc-court', 'conclude')).text)
    assert.equal(result.summary.mode, 'local')
  } finally { await h.cleanup() }
})

test('两个来源会话可并行奏对，后保存场次不覆盖另一会话更新', async () => {
  const h = harness()
  try {
    await h.command('npc-court', 'start {"title":"甲议","officials":["zhongshu","menxia"]}', 's1')
    await h.command('npc-court', 'start {"title":"乙议","officials":["zhongshu","menxia"]}', 's2')
    const releases: (() => void)[] = []
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    h.setStream(async function* () {
      await new Promise<void>(resolve => { releases.push(resolve); entered() })
      yield { type: 'text-delta', text: '本场真实奏对' }
    })
    const first = h.command('npc-court', 'advance', 's1')
    await ready
    h.setStream(async function* () { yield { type: 'text-delta', text: '乙场真实奏对' } })
    const second = await h.command('npc-court', 'advance', 's2')
    releases[0]!()
    assert.equal((await first).kind, 'success')
    assert.equal(second.kind, 'success')
    for (const id of ['s1', 's2']) {
      const view = JSON.parse((await h.command('npc-court', 'view', id)).text).court
      assert.equal(view.session.statements.length, 1)
    }
  } finally { await h.cleanup() }
})

test('宿主关闭能结束朝议来源解析悬挂并释放等待', { timeout: 1000 }, async () => {
  const h = harness()
  await h.command('npc-court', 'start {"title":"关闭验证","officials":["zhongshu","menxia"]}')
  let entered!: () => void
  const ready = new Promise<void>(r => { entered = r })
  h.setResolve(() => { entered(); return new Promise(() => {}) })
  const job = h.command('npc-court', 'advance')
  await ready
  await h.cleanup()
  await job
})
