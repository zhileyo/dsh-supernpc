import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import type { Task } from '../src/domain.ts'

type RpcResponse<T> = {
  result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
}
type CommandResponse = { result: { kind: string; text: string } }

const root = resolve(import.meta.dirname, '..')
const runtime = process.env.NPC_RUNTIME_DIR ? resolve(process.env.NPC_RUNTIME_DIR) : resolve(root, '.runtime')
const url = (await readFile(resolve(runtime, 'preview-url'), 'utf8')).trim()
const base = new URL(url).origin
const auth = await fetch(url, { redirect: 'manual' })
assert.equal(auth.status, 303)
const cookie = auth.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
assert.ok(cookie)
const page = await fetch(base, { headers: { cookie } })
const html = await page.text()
assert.equal(page.status, 200)
const clientUrl = html.match(/"id":"dsh-supernpc","url":"([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
assert.ok(clientUrl, '启动图缺少 NPC 客户端')
const client = await fetch(new URL(clientUrl, base), { headers: { cookie } })
const code = await client.text()
assert.equal(client.status, 200)
assert.ok(code.includes('id: "dsh-supernpc"'))
console.log(JSON.stringify({ auth: auth.status, page: page.status, client: client.status, pluginInBoot: html.includes('dsh-supernpc'), clientModule: code.includes('__ModuleLoader__') }))
const rpc = async <T>(method: string, payload: unknown): Promise<RpcResponse<T>> => {
  const response = await fetch(`${base}/api/${method}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: payload } }) })
  return await response.json() as RpcResponse<T>
}
await mkdir(resolve(runtime, 'work'), { recursive: true })
const create = await rpc<{ sessionId: string }>('session/create', { request: { cwd: resolve(runtime, 'work') } })
// 仅记录错误码；不可输出凭据或完整配置。
const error = create.result.ok ? undefined : create.result.error
console.log(JSON.stringify({ sessionCreated: create.result.ok, error: error?.code, message: error?.message }))
if (create.result?.ok) {
  const id = create.result.value.sessionId
  const commands = await rpc<{ name: string }[]>('commands/list', { agentId: id })
  assert.ok(commands.result.ok)
  assert.ok(commands.result.value.some(c => c.name === 'npc'))
  const accepted = await rpc<CommandResponse>('commands/execute', { agentId: id, line: '/npc 回答一加一等于几', submittedAttachments: [] })
  assert.ok(accepted.result.ok)
  assert.equal(accepted.result.value.result.kind, 'success')
  let tasks: Task[] = []
  const deadline = Date.now() + 20_000
  do {
    const board = await rpc<CommandResponse>('commands/execute', { agentId: id, line: '/npc-board list', submittedAttachments: [] })
    assert.ok(board.result.ok)
    tasks = JSON.parse(board.result.value.result.text)
    if (tasks.some(t => ['stopped', 'delivered'].includes(t.status))) break
    await new Promise(resolve => setTimeout(resolve, 150))
  } while (Date.now() < deadline)
  assert.ok(tasks.some(t => ['stopped', 'delivered'].includes(t.status)), '宿主执行未在限时内结案或明确停办')
  assert.ok(tasks.every(t => t.status !== 'stopped' || !t.delivery), '停办不可假交旨')
  const metrics = await rpc<CommandResponse>('commands/execute', { agentId: id, line: '/npc-board metrics {}', submittedAttachments: [] })
  assert.ok(metrics.result.ok)
  assert.equal(metrics.result.value.result.kind, 'success')
  const measured = JSON.parse(metrics.result.value.result.text)
  assert.equal(measured.counts.received, tasks.length)
  assert.equal(measured.counts.delivered, 0)
  assert.equal(measured.rates.automaticDelivery.value, null)
  const snapshot = await rpc<CommandResponse>('commands/execute', { agentId: id, line: '/npc-board snapshot', submittedAttachments: [] })
  assert.ok(snapshot.result.ok)
  const projected = JSON.parse(snapshot.result.value.result.text)
  assert.equal(projected.tasks[0].budget.maxTokens, '未配置硬限')
  assert.ok(projected.tasks[0].tokenUsage)
  console.log(JSON.stringify({ npcCommandRegistered: true, accepted: true, tasks: tasks.map(t => ({ status: t.status, stopReason: t.stopReason, attempts: t.attempts.length })) }))
  console.log(JSON.stringify({ metrics: { received: measured.counts.received, delivered: measured.counts.delivered,
    automaticDelivery: measured.rates.automaticDelivery.value }, tokenBudgetVisible: true }))
  const courtCommand = async (line: string) => {
    const result = await rpc<CommandResponse>('commands/execute', { agentId: id, line, submittedAttachments: [] })
    assert.ok(result.result.ok)
    assert.equal(result.result.value.result.kind, 'success', result.result.value.result.text)
    return JSON.parse(result.result.value.result.text)
  }
  const capabilities = (await courtCommand('/npc-board context')).settings
  assert.equal(typeof capabilities.model, 'boolean')
  assert.equal(capabilities.agents, true)
  assert.ok(capabilities.checkedAt)
  const knowledgePage = await courtCommand(`/npc-knowledge list ${tasks[0].id}`)
  assert.deepEqual(knowledgePage.items, [])
  assert.equal((await courtCommand(`/npc-knowledge search ${tasks[0].id}`)).status, 'no-hit')
  const ministry = await rpc<CommandResponse>('commands/execute', { agentId: id,
    line: '/npc-board create {"role":"礼部尚书","text":"隔离文档委托"}', submittedAttachments: [] })
  assert.ok(ministry.result.ok)
  assert.equal(ministry.result.value.result.kind, 'success')
  console.log(JSON.stringify({ legacyWiring: { ministryEntry: true, modelCatalogReadable: capabilities.model,
    independentSpawn: capabilities.agents, knowledgeCommands: true, realModelDelivery: '未验：隔离宿主无模型' } }))
  await courtCommand(`/npc-board save-role-config ${JSON.stringify({ roleId: '中书令', expectedRevision: 0,
    fields: { name: '隔离策士', duty: '核对议题', description: '隔离宿主无模型探针', instructions: '先列边界', model: null } })}`)
  const opened = await courtCommand('/npc-court start {"title":"隔离朝议探针","officials":["zhongshu","menxia"],"maxRounds":1}')
  assert.equal(opened.court.session.roster.find((o: { id: string }) => o.id === 'zhongshu').config.name, '隔离策士')
  const automatic = await courtCommand('/npc-court auto')
  assert.ok(['running', 'ready'].includes(automatic.court.session.phase))
  let discussion = automatic.court.session
  const courtDeadline = Date.now() + 5000
  while (discussion.phase !== 'ready' && Date.now() < courtDeadline) {
    await new Promise<void>(resolve => setTimeout(resolve, 100))
    discussion = (await courtCommand('/npc-court view')).court.session
  }
  assert.equal(discussion.phase, 'ready')
  assert.equal(discussion.statements.length, 2)
  assert.ok(discussion.statements.every((s: { mode: string; error?: string }) => s.mode === 'sim' && s.error))
  assert.equal(discussion.statements[0].name, '隔离策士')
  assert.equal((await courtCommand('/npc-court cancel')).cancelled, false)
  assert.equal((await courtCommand('/npc-court conclude')).summary.mode, 'local')
  console.log(JSON.stringify({ court: { officialCommands: true, frozenConfig: true, background: true,
    phase: discussion.phase, simulatedStatements: discussion.statements.length, realModelCancellation: '未验：隔离宿主无模型' } }))
  await writeFile(resolve(runtime, 'task-result.json'), JSON.stringify(tasks, null, 2), { mode: 0o600 })
}
await writeFile(resolve(runtime, 'probe-result.json'), JSON.stringify({ auth: auth.status, page: page.status, client: client.status, pluginInBoot: html.includes('dsh-supernpc'), sessionCreated: create.result.ok, error: error?.code }, null, 2))
