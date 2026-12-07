import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'
import { officialRole } from '../src/role-config.ts'
import { uiHarness } from './ui-test-harness.ts'

// 正式渲染器 → 正式桥协议 → 官方命令 → SQLite / 后台引擎；
// 仅宿主 SDK 服务与模型流受控替代，不访问真实 profile 或凭据。
const dir = mkdtempSync(join(tmpdir(), 'npc-court-browser-'))
type Reply = { kind: string; text: string }
type Handler = (args: { agent: unknown; rawInput: string }) => Promise<Reply>
const handlers = new Map<string, Handler>()
let dispose!: () => Promise<void>
const modelCalls: any[] = []
let finish!: () => void
let slow = true
apply({
  commands: { register: (spec: { name: string; handler: Handler }) => handlers.set(spec.name, spec.handler) },
  on() {}, effect(factory: () => () => Promise<void>) { dispose = factory() },
  logger: () => ({ error() {} }),
  sessionController: { resolveAgent: async () => ({ agent: { model: { current: () => ({ provider: 'p', model: 'source' }) } } }) },
  llm: {
    listProviders: () => [{ id: 'p', name: '提供方' }], listModels: async () => [{ id: 'custom' }],
    resolveModelInfo: async (_: string, model: string) => ({ id: model }),
    stream: async function* (request: any) {
      modelCalls.push(request)
      if (slow) await new Promise<void>(resolve => { finish = resolve })
      yield { type: 'text-delta', text: slow ? '迟到不得入卷' : '请先核对预算' }
    },
  },
} as unknown as Context, { dataDir: dir })
const agent = { id: 's1', session: { header: {} }, model: { current: () => ({ provider: 'p', model: 'source' }) } }
async function command(name: string, rawInput: string) {
  const result = await handlers.get(name)!({ agent, rawInput })
  if (result.kind !== 'success') throw new Error(result.text)
  return JSON.parse(result.text)
}
let h: Awaited<ReturnType<typeof uiHarness>> | undefined
try {
  await command('npc-board', `save-role-config ${JSON.stringify({ roleId: '中书令', expectedRevision: 0,
    fields: { name: '策士甲', duty: '预算核查', description: '先核事实', instructions: '先查账目',
      model: { provider: 'p', model: 'custom' } } })}`)
  const start = await command('npc-court', 'start {"title":"后台朝议验收","officials":["zhongshu","menxia"],"maxRounds":1}')
  h = await uiHarness({
    snapshot: start.court,
    court: (action, payload) => command('npc-court', `${action} ${JSON.stringify(payload ?? {})}`),
  })
  const { frame, page } = h
  await h.route('#court', '.court-session-panel')
  assert.match((await frame.locator('.court-seat-name').allTextContents()).join(' '), /策士甲/)
  await frame.locator('[data-court="auto"]').click()
  await frame.locator('[data-court="auto"]').filter({ hasText: '停步' }).waitFor()
  assert.equal(modelCalls.length, 1)
  assert.equal(modelCalls[0].model, 'custom')
  assert.match(modelCalls[0].system, /先查账目/)
  assert.ok(modelCalls[0].system.includes(officialRole('中书令').prompt!))
  assert.match(modelCalls[0].system, /本次场景合同（court）/)
  assert.match(modelCalls[0].system, /不执行角色规程中的立项/)
  assert.ok(!modelCalls[0].messages[0].content[0].text.includes(officialRole('中书令').prompt!))
  // 重新打开正式 UI：从持久后台状态恢复停步按钮，不能重新派发。
  await frame.goto(frame.url())
  await frame.locator('body[data-ready="true"]').waitFor()
  await h.route('#court', '.court-session-panel')
  await frame.locator('[data-court="auto"]').filter({ hasText: '停步' }).waitFor()
  assert.equal(modelCalls.length, 1)
  await frame.locator('#court-note').fill('先核预算')
  await frame.locator('#court-note').press('Enter')
  await frame.locator('.court-note').filter({ hasText: '先核预算' }).waitFor()
  await frame.locator('[data-court="auto"]').click()
  await frame.locator('[data-court="auto"]').filter({ hasText: '待取消确认' }).waitFor()
  assert.equal(await frame.locator('[data-court="conclude"]').isDisabled(), true)
  assert.equal(modelCalls[0].signal.aborted, true)
  finish()
  await frame.locator('[data-court="auto"]').filter({ hasText: '自动议事' }).waitFor()
  assert.equal(await frame.locator('.court-say').count(), 0)
  slow = false
  await frame.locator('[data-court="auto"]').click()
  await frame.locator('[data-court="conclude"]:not([disabled])').waitFor()
  await frame.waitForFunction(() => (window as any).NPCAPI.read().court.session.phase === 'ready')
  assert.equal(modelCalls.length, 3)
  assert.match(modelCalls[1].messages[0].content[0].text, /先核预算/)
  assert.equal(await frame.locator('[data-court="auto"]').count(), 0)
  await frame.locator('[data-court="conclude"]').click()
  await frame.locator('.court-summary').waitFor()
  const session = (await command('npc-court', 'view')).court.session
  assert.equal(session.phase, 'concluded')
  assert.equal(session.statements.length, 2)
  assert.ok(session.statements.every((s: any) => s.mode === 'llm'))
  assert.equal(session.summary.mode, 'llm')
  assert.equal(modelCalls.length, 4)
  await frame.locator('[data-court="history"]').click()
  await frame.locator('[data-court="history-detail"]').first().click()
  await frame.locator('.court-drawer .drawer-heading [data-court="history-back"]').waitFor()
  assert.equal(await frame.locator('.court-drawer .drawer-footer [data-court="history-back"], .court-drawer .drawer-footer [data-action="close"]').count(), 0)
  await frame.locator('.court-drawer .drawer-heading [data-court="history-back"]').click()
  await frame.locator('[data-court="history-detail"]').first().waitFor()
  await frame.locator('.court-drawer .drawer-heading [data-action="close"]').click()
  assert.deepEqual(h.errors, [])
  await page.screenshot({ path: join(tmpdir(), 'npc-court-browser.png') })
  console.log('朝议浏览器闭环通过：配置选模、后台返回、重载恢复、上谕、取消确认、迟到拦截、续议与散朝；SDK/模型为受控替身。')
} finally {
  await h?.close()
  await dispose()
  rmSync(dir, { recursive: true, force: true })
}
