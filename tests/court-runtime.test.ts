import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { CourtRuntime } from '../src/court-runtime.ts'
import { buildPrompt, nextSpeaker, courtView } from '../src/court.ts'
import { officialRole } from '../src/role-config.ts'

const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'npc-court-runtime-'))
  const store = new Store(dir)
  return { store, dir, close() { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}
test('开殿冻结来源百官配置，提示词名称职责偏好与选模一致，后续改配置不改历史', async () => {
  const f = fixture()
  let configSeen: unknown
  const runtime = new CourtRuntime(f.store, async request => {
    configSeen = request.config
    assert.match(request.prompt, /策士甲/)
    assert.match(request.system, /先查事实/)
    assert.ok(request.system.includes('完整规程甲'))
    assert.match(request.system, /本次场景合同（court）/)
    assert.match(request.system, /不执行角色规程中的立项/)
    assert.ok(!request.system.includes('修改后规程乙'))
    return '臣请核验'
  })
  try {
    const fields = { ...officialRole('中书令'), name: '策士甲', duty: '核查', instructions: '先查事实', prompt: '完整规程甲',
      model: { provider: 'p', model: 'custom' } }
    f.store.roleWrite('s1', '中书令', fields, 0)
    const session = runtime.start('s1', { title: '甲议', officials: ['zhongshu', 'menxia'], maxRounds: 1 })
    f.store.roleWrite('s1', '中书令', { ...fields, name: '策士乙', prompt: '修改后规程乙' }, 1)
    assert.equal(nextSpeaker(session)?.official.name, '策士甲')
    assert.match(buildPrompt(session, nextSpeaker(session)!.official), /v1/)
    await runtime.advance('s1', session.id)
    assert.equal(f.store.courtRead().sessions[0].statements[0].name, '策士甲')
    assert.deepEqual((configSeen as any).model, { provider: 'p', model: 'custom' })
    assert.equal((configSeen as any).revision, 1)
  } finally { runtime.close(); f.close() }
})
test('自动议事立即返回、后台完成到待散朝；同来源互斥、跨来源不互锁', async () => {
  const f = fixture()
  let finish!: (text: string) => void
  const runtime = new CourtRuntime(f.store, request => request.sourceSessionId === 's1'
    ? new Promise(resolve => { finish = resolve }) : Promise.resolve('乙奏'))
  try {
    const one = runtime.start('s1', { title: '甲议', officials: ['zhongshu', 'menxia'], maxRounds: 1 })
    const two = runtime.start('s2', { title: '乙议', officials: ['zhongshu', 'menxia'], maxRounds: 1 })
    runtime.auto('s1', one.id)
    await tick()
    assert.equal(runtime.get('s1', one.id).execution?.status, 'running')
    assert.throws(() => runtime.auto('s1', one.id), /在途|正在/)
    await runtime.advance('s2', two.id)
    assert.equal(runtime.get('s2', two.id).statements.length, 1)
    finish('甲第一奏')
    await tick()
    finish('甲第二奏')
    await tick()
    assert.equal(runtime.get('s1', one.id).phase, 'ready')
    assert.equal(runtime.get('s1', one.id).execution?.status, 'idle')
    assert.equal(runtime.get('s1', one.id).summary, null)
  } finally { runtime.close(); f.close() }
})
test('归拢纪要使用开殿冻结的门下全文，不因后续保存而换规程', async () => {
  const f = fixture()
  const requests: { system: string; prompt: string }[] = []
  const runtime = new CourtRuntime(f.store, async request => { requests.push(request); return '臣请核对' })
  try {
    f.store.roleWrite('s1', '门下侍中', { ...officialRole('门下侍中'), prompt: '门下完整规程甲' }, 0)
    const session = runtime.start('s1', { title: '甲议', officials: ['zhongshu', 'menxia'], maxRounds: 1 })
    f.store.roleWrite('s1', '门下侍中', { ...officialRole('门下侍中'), prompt: '门下完整规程乙' }, 1)
    await runtime.conclude('s1', session.id)
    assert.ok(requests[0]!.system.includes('门下完整规程甲'))
    assert.match(requests[0]!.system, /本次场景合同（court）/)
    assert.ok(!requests[0]!.system.includes('门下完整规程乙'))
    assert.ok(!requests[0]!.prompt.includes('门下完整规程甲'))
    assert.equal(runtime.get('s1', session.id).summary?.mode, 'llm')
  } finally { runtime.close(); f.close() }
})
test('停步发送取消，在途未确认拒绝续议；迟到不落奏对也不拟对，确认后可继续', async () => {
  const f = fixture()
  let finish!: (text: string) => void
  let signal!: AbortSignal
  const runtime = new CourtRuntime(f.store, request => {
    signal = request.signal
    return new Promise(resolve => { finish = resolve })
  })
  try {
    const one = runtime.start('s1', { title: '甲议', officials: ['zhongshu', 'menxia'] })
    runtime.auto('s1', one.id)
    await tick()
    assert.throws(() => runtime.cancel('s2', one.id), /归属/)
    runtime.cancel('s1', one.id)
    assert.equal(signal.aborted, true)
    assert.equal(runtime.get('s1', one.id).execution?.status, 'cancelling')
    assert.throws(() => runtime.auto('s1', one.id), /在途|正在/)
    assert.equal(runtime.get('s1', one.id).statements.length, 0)
    finish('晚到奏对')
    await tick()
    assert.equal(runtime.get('s1', one.id).execution?.status, 'idle')
    assert.equal(runtime.get('s1', one.id).statements.length, 0)
    runtime.auto('s1', one.id)
    await tick()
    runtime.cancel('s1', one.id)
    finish('另一次迟到')
    await tick()
  } finally { runtime.close(); f.close() }
})
test('在途插话保留且下步读取；取消散朝不产生纪要', async () => {
  const f = fixture()
  let finish!: (text: string) => void
  const runtime = new CourtRuntime(f.store, () => new Promise(resolve => { finish = resolve }))
  try {
    const one = runtime.start('s1', { title: '甲议', officials: ['zhongshu', 'menxia'] })
    const step = runtime.advance('s1', one.id)
    await tick()
    runtime.say('s1', one.id, '先核预算')
    finish('已奏')
    await step
    assert.equal(runtime.get('s1', one.id).emperorNotes[0].text, '先核预算')
    assert.equal(runtime.get('s1', one.id).statements.length, 1)
    const end = runtime.conclude('s1', one.id)
    const rejected = assert.rejects(end, /取消/)
    await tick()
    runtime.cancel('s1', one.id)
    finish('晚到纪要')
    await rejected
    assert.equal(runtime.get('s1', one.id).summary, null)
    assert.equal(runtime.get('s1', one.id).phase, 'running')
  } finally { runtime.close(); f.close() }
})
test('宿主关闭保存在途中断，重建不盲目续跑；旧宿主迟到不能更改新台账', async () => {
  const f = fixture()
  let finish!: (text: string) => void
  const runtime = new CourtRuntime(f.store, () => new Promise(resolve => { finish = resolve }))
  let calls = 0
  let reopened: Store | undefined
  try {
    const one = runtime.start('s1', { title: '甲议', officials: ['zhongshu', 'menxia'] })
    runtime.auto('s1', one.id)
    await tick()
    runtime.close()
    f.store.close()
    reopened = new Store(f.dir)
    const recovered = new CourtRuntime(reopened, async () => { calls++; return '不应奏对' })
    assert.equal(recovered.get('s1', one.id).execution?.status, 'interrupted')
    assert.throws(() => recovered.auto('s1', one.id), /确认|中断/)
    assert.throws(() => recovered.say('s1', one.id, '旧场插话'), /中断|查阅/)
    const next = recovered.start('s1', { title: '新议', officials: ['zhongshu', 'menxia'], maxRounds: 1 })
    assert.notEqual(next.id, one.id)
    assert.equal(recovered.get('s1', one.id).execution?.status, 'interrupted')
    assert.ok(recovered.get('s1', one.id).execution?.callId)
    const saved = reopened.courtRead()
    finish('旧宿主迟到')
    await tick()
    assert.deepEqual(reopened.courtRead(), saved)
    assert.equal(calls, 0)
    await recovered.advance('s1', next.id)
    assert.equal(recovered.get('s1', next.id).statements.length, 1)
    assert.equal(recovered.get('s1', one.id).statements.length, 0)
    await recovered.conclude('s1', next.id)
    assert.equal(courtView(reopened.courtRead()).session?.id, next.id, '新场散朝后不重新选中旧中断场次')
    assert.equal(recovered.get('s1', one.id).summary, null)
    recovered.close()
  } finally { runtime.close(); reopened?.close(); f.close() }
})
test('在途运行和取消中仍阻挡另开一议，不借新场绕过原调用确认', async () => {
  const f = fixture()
  let finish!: (text: string) => void
  const runtime = new CourtRuntime(f.store, () => new Promise(resolve => { finish = resolve }))
  try {
    const session = runtime.start('s1', { title: '甲议' })
    runtime.auto('s1', session.id)
    await tick()
    assert.throws(() => runtime.start('s1', { title: '乙议' }), /在途|正在/)
    runtime.cancel('s1', session.id)
    assert.throws(() => runtime.start('s1', { title: '乙议' }), /在途|正在/)
    finish('取消后迟到')
    await tick()
    assert.throws(() => runtime.start('s1', { title: '乙议' }), /先散朝/)
  } finally { runtime.close(); f.close() }
})
test('宿主在发起模型前关闭，无调用身份的新宿主可显式续议', async () => {
  const f = fixture()
  const runtime = new CourtRuntime(f.store, async () => '不应调用')
  try {
    const one = runtime.start('s1', { title: '未开奏' })
    runtime.auto('s1', one.id)
    runtime.close()
    await tick()
    assert.equal(runtime.get('s1', one.id).execution?.callId, undefined)
    const recovered = new CourtRuntime(f.store, async () => '续奏')
    try {
      assert.equal(recovered.get('s1', one.id).execution?.status, 'idle')
      await recovered.advance('s1', one.id)
      assert.equal(recovered.get('s1', one.id).statements[0].text, '续奏')
    } finally { recovered.close() }
  } finally { runtime.close(); f.close() }
})
