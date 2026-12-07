import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { uiDocument } from './ui-document.ts'
import { officialRoles } from '../src/role-config.ts'

// 真实浏览器与构建 UI；桥返回测试档案，不连接真实 home、模型或项目。
export async function uiHarness(options: { court?: (action: string, payload: any) => Promise<any>; knowledge?: (payload: any) => Promise<any>; snapshot?: any } = {}) {
  const html = await uiDocument()
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end(request.url?.startsWith('/ui') ? html : '<!doctype html><body></body>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const browser = await chromium.launch({
    ...(process.env.NPC_CHROME_PATH ? { executablePath: process.env.NPC_CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
  })
  try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  if (options.court) await page.exposeFunction('backendCourt', options.court)
  if (options.knowledge) await page.exposeFunction('backendKnowledge', options.knowledge)
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.stack || error.message))
  await page.goto(new URL('../docs/ui-prototype/variant.html', import.meta.url).href, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.locator('body[data-ready="true"]').waitFor()
  const seed = await page.evaluate(() => (window as any).NPCAPI.read())
  if (options.snapshot) seed.court = options.snapshot
  seed.tasks.forEach((task: any) => { if (task.status === 'running') task.status = 'queued' })
  seed.projects = [{ id: 'p1', name: '文档项目', path: '/tmp/ui-p23' }, { id: 'p2', name: '工程项目', path: '/tmp/ui-other' }]
  seed.defaultProjectId = 'p1'
  seed.roles = structuredClone(officialRoles)
  seed.officialRoles = structuredClone(officialRoles)
  seed.courtContext = { sessionId: 's1', projectName: '文档项目', cwd: '/tmp/ui-p23' }
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.evaluate(({ seed, origin }) => {
    const w = window as any
    w.fixture = seed
    w.messages = []
    w.delays = {}
    w.failures = {}
    w.responses = {}
    window.addEventListener('message', async event => {
      const { channel, id, action, payload } = event.data || {}
      if (!id) return
      w.messages.push({ channel, action, payload })
      if (w.delays[action]) await new Promise(resolve => setTimeout(resolve, w.delays[action]))
      let value: any = true
      if (action === 'appearance') value = { design: 'paper', layout: 'recommended', theme: 'light' }
      if (['summaries', 'changes', 'more-tasks'].includes(action)) value = {
        projects: structuredClone(w.fixture.projects), defaultProjectId: w.fixture.defaultProjectId,
        storageWarning: w.fixture.storageWarning ?? '', tasks: w.fixture.tasks.map((task: any) => {
          const { rounds, raw, audit, delivery, acceptance, requirement, ...summary } = task
          return { ...summary, revision: task.revision ?? 1 }
        }), audit: [], hasMore: false,
      }
      if (action === 'context') value = {
        court: w.fixture.court, morning: w.fixture.morning, settings: w.fixture.settings,
        projects: w.fixture.projects, defaultProjectId: w.fixture.defaultProjectId, courtContext: w.fixture.courtContext,
        roles: w.fixture.roles,
      }
      if (action === 'role-config') {
        const official = w.fixture.officialRoles.find((r: any) => r.id === payload.roleId)
        value = { config: w.fixture.roles.find((r: any) => r.id === payload.roleId), official,
          sessionId: 's1', sourceModel: { provider: 'source', model: 'base' },
          models: [{ provider: 'p', id: 'm', name: '测试提供方 · m' }], warnings: [] }
      }
      if (action === 'save-role-config' && !w.failures[action]) {
        const current = w.fixture.roles.find((r: any) => r.id === payload.roleId)
        const official = w.fixture.officialRoles.find((r: any) => r.id === payload.roleId)
        const config = { ...official, ...(payload.fields || {}), customized: payload.fields !== null, revision: current.revision + 1 }
        w.fixture.roles = w.fixture.roles.map((r: any) => r.id === payload.roleId ? config : r)
        value = { config }
      }
      if (action === 'detail') {
        value = structuredClone(w.fixture.tasks.find((task: any) => task.id === payload.id))
        if (value) value.revision ??= 1
      }
      if (action === 'export-task') {
        const task = w.fixture.tasks.find((task: any) => task.id === payload.id)
        value = task?.raw ?? { format: 'onenpc.v3', task, events: task?.audit ?? [] }
      }
      if (action === 'export-audit') value = w.fixture.tasks.flatMap((task: any) => task.audit ?? [])
      if (action === 'create') value = 'accepted-p23'
      if (action === 'knowledge') {
        try { value = w.backendKnowledge ? await w.backendKnowledge(payload) : w.responses.knowledge ?? { items: [], nextCursor: null } }
        catch (error) {
          ;(event.source as Window).postMessage({ channel, id, error: String(error) }, '*')
          return
        }
      }
      if (action === 'court' || action === 'morning') {
        try {
          value = action === 'court' && w.backendCourt
            ? await w.backendCourt(payload.action, payload.payload)
            : w.responses[action] || { [action]: w.fixture[action] }
        } catch (error) {
          ;(event.source as Window).postMessage({ channel, id, error: String(error) }, '*')
          return
        }
        if (value?.court) w.fixture.court = value.court
      }
      if (action === 'metrics') value = w.responses.metrics ?? []
      if (action === 'task-action' && !w.failures[action]) {
        const t = w.fixture.tasks.find((task: any) => task.id === payload.id)
        if (t && payload.action === 'archive') t.archived = !t.archived
      }
      ;(event.source as Window).postMessage({ channel, id, value, error: w.failures[action] }, '*')
    })
    const iframe = document.createElement('iframe')
    iframe.style.cssText = 'width:100%;height:100vh;border:0;display:block'
    document.body.style.margin = '0'
    iframe.src = `${origin}/ui`
    document.body.append(iframe)
  }, { seed, origin })
  const handle = await page.locator('iframe').elementHandle()
  const frame = (await handle!.contentFrame())!
  await frame.locator('body[data-ready="true"]').waitFor()
  const refresh = () => frame.evaluate(async () => { await (window as any).NPCAPI.snapshot() })
  const route = async (hash: string, selector: string) => {
    await frame.evaluate(hash => { location.hash = hash }, hash)
    await frame.locator(selector).waitFor()
  }
  return {
    page, frame, errors, refresh, route,
    close: async () => {
      await browser.close()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
  } catch (error) {
    await browser.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    throw error
  }
}
