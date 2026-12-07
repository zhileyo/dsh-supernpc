import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

async function harness() {
  const requests: any[] = []
  const listeners: Record<string, any> = {}
  const timers: number[] = []
  const responses: Record<string, any> = {}
  const element = { value: '', innerHTML: '', textContent: '', addEventListener() {} }
  const parent = { postMessage(request: any) {
    requests.push(request)
    const value = (typeof responses[request.action] === 'function' ? responses[request.action](request) : responses[request.action]) ?? (request.action === 'detail' ? { id: request.payload.id, rounds: [{ n: 1 }], revision: 1,
      raw: { task: { activeAttempt: 'a1' } } }
      : request.action === 'summaries' || request.action === 'changes'
        ? { tasks: [{ id: '11111111-1111-1111-1111-111111111111', revision: 1, status: 'running' }] } : true)
    void Promise.resolve(value).then(value => listeners.message({ source: parent, data: { channel: request.channel, id: request.id, value } }),
      error => listeners.message({ source: parent, data: { channel: request.channel, id: request.id, error: error.message } }))
  } }
  const scope: any = { crypto: { randomUUID: () => String(requests.length) }, parent, Map, Set, Promise, Error,
    location: { hash: '#tasks' },
    Event: class {}, setTimeout: (_fn: any, delay: number) => { timers.push(delay); return timers.length },
    clearTimeout() {}, document: { body: { dataset: {} }, visibilityState: 'visible',
      getElementById: () => element, addEventListener() {} } }
  scope.window = scope
  scope.addEventListener = (name: string, fn: any) => { listeners[name] = fn }
  scope.dispatchEvent = () => {}
  const output = await build({ entryPoints: ['src/ui-runtime.ts'], bundle: true, write: false, platform: 'browser', format: 'iife' })
  vm.runInNewContext(await readFile(new URL('../docs/ui-prototype/presentation.js', import.meta.url), 'utf8'), scope)
  vm.runInNewContext(output.outputFiles[0].text, scope)
  return { api: scope.NPCAPI, ui: scope.NPCUI, requests, timers, responses, scope,
    source(sid: string) { listeners.message({ source: parent, data: { channel: requests.at(-1)?.channel,
      type: 'court-source', value: { sessionId: sid } } }) } }
}

test('百官入口全部开放，经验通过官方桥提交且设置展示真实来源能力', async () => {
  const h = await harness()
  h.responses.context = { projects: [{ id: 'p', path: '/tmp/p' }], settings: {
    sourceModel: { provider: 'provider', model: 'available' }, model: true, agents: false, checkedAt: '2026-11-25',
  } }
  await h.api.context()
  const form = h.ui.newForm('礼部尚书', '', String, String)
  assert.match(form, /礼部尚书/)
  assert.equal((form.match(/name="role">([\s\S]*?)<\/select>/)?.[1].match(/<option/g) ?? []).length, 12)
  assert.match(form, /name="requestedGrade".*自动判级/s)
  assert.equal(h.ui.buttonAttrs('new-role', 'data-role="尚书令"'), '')
  const panel = h.ui.settings(String, String)
  assert.match(panel, /provider.*available/)
  assert.match(panel, /独立派单.*不可用/)
  h.responses.knowledge = { items: [] }
  await h.api.knowledge('task', 'list')
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests.at(-1).payload)), { taskId: 'task', action: 'list', options: {} })
  await assert.rejects(h.api.knowledge('task', 'delete'), /经验操作/)
})

test('迟到朝议查询不能覆盖自动命令的新状态或退回三十秒轮询', async () => {
  const h = await harness()
  h.scope.location.hash = '#court'
  h.responses.court = { court: { revision: 1, session: { execution: { status: 'idle' } } } }
  await h.api.court('view')
  h.responses.summaries = { tasks: [] }
  let release!: (value: unknown) => void
  let entered!: () => void
  const ready = new Promise<void>(r => { entered = r })
  h.responses.court = (request: any) => request.payload.action === 'view'
    ? new Promise(r => { release = r; entered() })
    : { court: { revision: 2, session: { execution: { status: 'running', automatic: true } } } }
  const refreshing = h.api.refresh()
  await ready
  await h.api.court('auto')
  release({ court: { revision: 1, session: { execution: { status: 'idle' } } } })
  await refreshing
  assert.equal(h.api.read().court.session.execution.status, 'running')
  assert.equal(h.timers.at(-1), 2000)
})
test('宿主切换来源使旧上下文响应失效，朝议命令固定当前快照来源', async () => {
  const h = await harness()
  h.responses.context = { courtContext: { sessionId: 's1' }, court: { sourceSessionId: 's1', revision: 1 } }
  await h.api.context()
  let release!: (value: unknown) => void
  let entered!: () => void
  const ready = new Promise<void>(r => { entered = r })
  let count = 0
  h.responses.context = () => ++count === 1 ? new Promise(r => { release = r; entered() })
    : { courtContext: { sessionId: 's2' }, court: { sourceSessionId: 's2', revision: 1 } }
  const old = h.api.context()
  await ready
  h.source('s2')
  await new Promise<void>(r => setImmediate(r))
  release({ courtContext: { sessionId: 's1' }, court: { sourceSessionId: 's1', revision: 1 } })
  await old
  assert.equal(h.api.read().courtContext.sessionId, 's2')
  assert.equal(h.api.read().court.sourceSessionId, 's2')
  await h.api.court('cancel', { sessionId: 'COURT-2' })
  assert.equal(h.requests.at(-1).payload.sourceSessionId, 's2')
})
test('旧来源上下文的迟到错误不污染当前来源能力提示', async () => {
  const h = await harness()
  let reject!: (error: Error) => void
  let entered!: () => void
  const ready = new Promise<void>(r => { entered = r })
  let count = 0
  h.responses.context = () => ++count === 1 ? new Promise((_r, fail) => { reject = fail; entered() })
    : { courtContext: { sessionId: 's2' }, settings: { model: true, sourceModel: { provider: 's2', model: 'new' } } }
  const old = h.api.context()
  await ready
  h.source('s2')
  await new Promise<void>(r => setImmediate(r))
  reject(new Error('旧来源模型不可用'))
  await old
  assert.equal(h.api.read().courtContext.sessionId, 's2')
  assert.equal(h.api.read().contextWarning, '')
})

test('朝议后台状态使轮询加速，刷新只读view，隐藏时不继续排队', async () => {
  const h = await harness()
  h.scope.location.hash = '#court'
  h.responses.court = { court: { session: { execution: { status: 'running', automatic: true } } } }
  await h.api.court('auto', { sessionId: 'COURT-1' })
  assert.equal(h.timers.at(-1), 2000)
  h.responses.summaries = { tasks: [] }
  await h.api.refresh()
  assert.deepEqual(h.requests.filter(r => r.action === 'court').map(r => r.payload.action), ['auto', 'view'])
  h.scope.document.visibilityState = 'hidden'
  const count = h.timers.length
  await h.api.court('cancel', { sessionId: 'COURT-1' })
  // 仅桥请求自身的响应截止 timer；隐藏时不增加轮询 timer。
  assert.equal(h.timers.length, count + 1)
})

test('治理入口生成有效官方命令，拒绝无理由、坏 JSON 和无效预算', async () => {
  const h = await harness()
  const t = { id: '11111111-1111-1111-1111-111111111111', status: 'stopped',
    raw: { task: {} }, budget: { maxCalls: 16, maxSteps: 80 } }
  assert.equal(h.ui.governanceCommand(t, 'reconcile'), `/npc-board reconcile ${t.id}`)
  const line = h.ui.governanceCommand(t, 'criteria', '[{"id":"A1","text":"完整回答"}]', '补齐条陈')
  assert.deepEqual(JSON.parse(line.slice(line.indexOf('{'))), { criteria: [{ id: 'A1', text: '完整回答' }], reason: '补齐条陈' })
  assert.throws(() => h.ui.governanceCommand(t, 'criteria', '[]', '理由'))
  assert.throws(() => h.ui.governanceCommand(t, 'criteria', '{', '理由'))
  assert.throws(() => h.ui.governanceCommand(t, 'budget', '{"maxCalls":17,"maxSteps":80}', ''))
  assert.throws(() => h.ui.governanceCommand(t, 'budget', '{"maxCalls":1.5,"maxSteps":80}', '扩容'))
})

test('续办和五种裁定动作接真实桥，带完整 payload，状态交后端裁决', async () => {
  const h = await harness()
  await h.api.snapshot()
  assert.ok(h.timers.includes(2000))
  const id = '11111111-1111-1111-1111-111111111111'
  for (const action of ['resume', 'reconcile', 'criteria', 'budget', 'revise', 'notify']) {
    const payload = { reason: '据实裁定', plan: { scope: ['src/'] },
      evidence: [{ fingerprint: 'fp', bodyHash: 'hash', resolution: '已收敛范围' }] }
    await h.api.taskAction(id, action, payload)
    assert.equal(h.requests.filter(r => r.action === 'task-action').at(-1).payload.action, action)
    assert.deepEqual(h.requests.filter(r => r.action === 'task-action').at(-1).payload.options, payload)
  }
  await assert.rejects(h.api.taskAction(id, 'unknown'), /尚未实现/)
})

test('审计游标不前进时拒绝污染奏卷，正常分页沿用中文事件映射', async () => {
  const h = await harness()
  const id = '11111111-1111-1111-1111-111111111111'
  h.responses.detail = { id, rounds: [{ n: 1 }], revision: 1, raw: { task: {}, events: [] }, audit: [],
    auditPage: { hasMore: true, nextCursor: 'first' }, auditEventNames: { 'compensation-unknown': '补偿结果待核' } }
  h.responses.audit = { items: [{ id: 'e1', taskId: id, at: '2026-11-23T00:00:00Z', kind: 'compensation-unknown' }],
    hasMore: true, nextCursor: 'first' }
  await assert.rejects(h.api.audit(id), /游标/)
  assert.equal((await h.api.detail(id)).audit.length, 0)
  h.responses.audit = { ...h.responses.audit, hasMore: false, nextCursor: null }
  const t = await h.api.audit(id)
  assert.equal(t.audit[0].action, '补偿结果待核')
  assert.equal(h.requests.filter(r => r.action === 'audit').at(-1).payload.cursor, 'first')
})

test('预算已扩容不因历史预算停因永久禁用续办', async () => {
  const h = await harness()
  const t = { id: '11111111-1111-1111-1111-111111111111', raw: { task: {} },
    stop: { kind: 'budget', reason: '旧预算耗尽', actions: ['resume'] },
    budget: { calls: 16, steps: 80, maxCalls: 24, maxSteps: 120 } }
  assert.doesNotMatch(h.ui.resumeForm(t, String), /type="submit"[^>]*disabled/)
})

test('裁变模板带原方案和负证据身份，但不能代填解决依据', async () => {
  const h = await harness()
  const t = { id: '11111111-1111-1111-1111-111111111111', status: 'stopped',
    raw: { task: { plan: { kind: 'modify', scope: ['src/'], checks: [], factors: {}, criteria: [] },
      negative: [{ fingerprint: 'fp', bodyHash: 'hash', alternative: '不得当作已解决依据' }] } } }
  const html = h.ui.governanceForm(t, 'revise', String)
  const template = JSON.parse(html.match(/name="json"[^>]*>([\s\S]*?)<\/textarea>/)[1])
  assert.deepEqual(template, { plan: t.raw.task.plan, reason: '',
    evidence: [{ fingerprint: 'fp', bodyHash: 'hash', resolution: '' }] })
  assert.throws(() => h.ui.governancePayload(t, 'revise', JSON.stringify(template), '换方案'), /解决依据/)
  template.evidence[0].resolution = '把写入收敛到批准范围，并重新核验'
  assert.deepEqual(JSON.parse(JSON.stringify(h.ui.governancePayload(t, 'revise', JSON.stringify(template), '换方案'))),
    { ...template, reason: '换方案' })
  t.raw.task.plan.scope = ['外部变化']
  assert.deepEqual(template.plan.scope, ['src/'])
})

test('连续裁变表单仅带入后端当前负证据，正文换算法不要求用户计算摘要', async () => {
  const h = await harness()
  const current = { fingerprint: 'current', bodyHash: 'current-hash', rootCause: '遗漏零边界' }
  const t = { id: '11111111-1111-1111-1111-111111111111', status: 'stopped',
    revisionNegatives: [current],
    raw: { task: { plan: { proposal: { changes: 'filter(x => x > 0)' } },
      negative: [{ fingerprint: 'old', bodyHash: 'old-hash' }, current] } } }
  const html = h.ui.governanceForm(t, 'revise', String)
  const template = JSON.parse(html.match(/name="json"[^>]*>([\s\S]*?)<\/textarea>/)[1])
  assert.equal(template.evidence.length, 1)
  assert.equal(template.evidence[0].fingerprint, 'current')
  assert.deepEqual(template.evidence[0].proposalChange, {
    rootCause: '遗漏零边界', previous: 'filter(x => x > 0)', next: '',
  })
  template.evidence[0].resolution = '针对遗漏零边界，将filter(x => x > 0)换为filter(x => x >= 0)'
  template.evidence[0].proposalChange.next = 'filter(x => x >= 0)'
  assert.deepEqual(JSON.parse(JSON.stringify(h.ui.governancePayload(t, 'revise', JSON.stringify(template), '修正边界'))).evidence,
    template.evidence)
})

test('常规治理菜单无品级入口，三驳裁定由宿主投影开放，终态无写操作', async () => {
  const h = await harness()
  const t = { id: '11111111-1111-1111-1111-111111111111', status: 'running', rejected: 6 }
  const actions = h.ui.governanceActions(t, String)
  assert.equal(actions, '')
  assert.throws(() => h.ui.governanceForm(t, 'grade', String), /下旨/)
  assert.throws(() => h.ui.governancePayload(t, 'grade', '{"grade":"M"}', '改级'), /入口无效/)
  assert.doesNotMatch(h.ui.governanceActions({ ...t, status: 'stopped', stop: { kind: 'quality' } }, String), /data-kind="revise"/)
  const breaker = { ...t, status: 'stopped', stop: { kind: 'breaker' }, rejectionDecisionAvailable: true }
  assert.match(h.ui.governanceActions(breaker, String), /data-kind="revise"[^>]*>封驳裁定/)
  assert.doesNotMatch(h.ui.governanceActions({ ...breaker, rejectionDecisionAvailable: false }, String), /data-kind="revise"/)
  for (const status of ['delivered', 'canceled']) assert.equal(h.ui.governanceActions({ ...breaker, status }, String), '')
})

test('下旨表单品级完整传到官方桥，非法值不受理，自动选择不携带强制值', async () => {
  const h = await harness()
  h.responses.context = { projects: [{ id: 'p', path: '/tmp/p' }], settings: {} }
  await h.api.context()
  const input = { projectId: 'p', role: '中书令', requirement: '修改文件', requestedGrade: 'M' }
  await h.api.createTask(input)
  assert.equal(h.requests.find(r => r.action === 'create').payload.requestedGrade, 'M')
  const before = h.requests.filter(r => r.action === 'create').length
  await assert.rejects(h.api.createTask({ ...input, requestedGrade: 'bad' }), /品级/)
  assert.equal(h.requests.filter(r => r.action === 'create').length, before)
  await h.api.createTask({ ...input, requestedGrade: '' })
  assert.equal(h.requests.filter(r => r.action === 'create').at(-1).payload.requestedGrade, undefined)
})

test('后端明确阻断时续办表单不提供普通提交，治理协议仍保留', async () => {
  const h = await harness()
  const t = { id: '11111111-1111-1111-1111-111111111111', status: 'running',
    resumeBlocked: '精确执行仍在途，请先对账，不能直接续办',
    raw: { task: { activeAttempt: 'a1', compensationBlock: {} } } }
  assert.doesNotMatch(h.ui.resumeForm(t, String), /type="submit"|name="confirmed"/)
  assert.match(h.ui.resumeForm(t, String), /精确执行仍在途/)
  assert.deepEqual(JSON.parse(JSON.stringify(h.ui.governancePayload(t, 'budget', '{"maxCalls":24,"maxSteps":120}', '扩容'))),
    { maxCalls: 24, maxSteps: 120, reason: '扩容' })
  const breaker = { ...t, status: 'stopped', stop: { kind: 'breaker' }, rejectionDecisionAvailable: true }
  assert.match(h.ui.resumeForm(breaker, String), /封驳裁定/)
  assert.doesNotMatch(h.ui.resumeForm(breaker, String), /type="submit"/)
})
