import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import vm from 'node:vm'
import { stripTypeScriptTypes } from 'node:module'

const root = new URL('../docs/ui-prototype/', import.meta.url)

test('原型外观改值只预览，取消可恢复，保存布局后重载回外观栏目', () => {
  const header = readFileSync(new URL('variant.html', root), 'utf8')
  assert.ok(!header.includes('design-choice') && !header.includes('layout-choice') && !header.includes('theme-button'))
  assert.ok(header.includes('data-action="settings-open"'))
  const changes: ((event: { target: { id: string; value: string } }) => void)[] = []
  let navigated = ''
  const scope = vm.createContext({
    URL, URLSearchParams,
    location: { search: '?design=inkstone&layout=canvas', href: 'https://example.test/?design=inkstone&layout=canvas#audit', assign: (value: string) => { navigated = value } },
    document: { body: { dataset: {} }, title: '', addEventListener: (_: string, fn: typeof changes[number]) => changes.push(fn) },
    NPCMock: { settings: {} }, NPCAPI: { read: () => ({ settings: { theme: 'dark' } }) },
  })
  scope.window = scope
  vm.runInContext(readFileSync(new URL('presentation.js', root), 'utf8'), scope)
  vm.runInContext(readFileSync(new URL('variants.js', root), 'utf8'), scope)
  assert.equal(scope.document.body.dataset.design, 'inkstone')
  assert.equal(scope.document.body.dataset.layout, 'canvas')
  assert.equal(typeof scope.NPCVariants.board, 'function')
  const controls = scope.NPCVariants.appearance() as string
  assert.match(controls, /value="inkstone" selected/)
  assert.match(controls, /value="canvas" selected/)
  assert.match(controls, /value="dark" selected/)
  scope.NPCVariants.beginSettings()
  changes[0]({ target: { id: 'layout-choice', value: 'recommended' } })
  assert.equal(navigated, '', '尚未保存，不重载页面')
  assert.equal(scope.document.body.dataset.layout, 'recommended')
  scope.NPCVariants.cancelSettings()
  assert.equal(scope.document.body.dataset.layout, 'canvas')
  scope.NPCVariants.beginSettings()
  changes[0]({ target: { id: 'layout-choice', value: 'recommended' } })
  scope.NPCVariants.saveSettings()
  const url = new URL(navigated)
  assert.equal(url.searchParams.get('design'), 'inkstone')
  assert.equal(url.searchParams.get('layout'), 'recommended')
  assert.equal(url.hash, '#audit')
  assert.equal(url.searchParams.get('settings'), 'appearance')
})

test('宿主外观可在控件未挂载时应用，弹窗控件按当前值生成并同步', () => {
  const source = readFileSync(new URL('../src/ui-runtime.ts', import.meta.url), 'utf8')
  const fields = new Map<string, { value?: string; textContent?: string }>()
  const scope = vm.createContext({
    appearance: { design: 'paper', layout: 'recommended', theme: 'light' },
    appearanceSaving: false,
    data: { settings: {} },
    document: { body: { dataset: {} }, getElementById: (id: string) => fields.get(id) || null },
  })
  scope.window = scope
  scope.w = scope
  vm.runInContext(readFileSync(new URL('presentation.js', root), 'utf8'), scope)
  const start = source.indexOf('const designs:')
  const end = source.indexOf('function mergeSummaries(', start)
  assert.ok(start >= 0 && end > start)
  vm.runInContext(stripTypeScriptTypes(source.slice(start, end)), scope)
  vm.runInContext("applyAppearance({ design: 'inkstone', layout: 'canvas', theme: 'dark' })", scope)
  assert.equal(scope.document.body.dataset.design, 'inkstone')
  assert.equal(scope.data.settings.theme, 'dark')
  const controls = vm.runInContext('appearanceControls(String)', scope) as string
  assert.match(controls, /value="inkstone" selected/)
  assert.match(controls, /value="canvas" selected/)
  assert.match(controls, /value="dark" selected/)
  for (const id of ['design-choice', 'layout-choice', 'appearance-theme-choice', 'design-caption']) fields.set(id, {})
  vm.runInContext("applyAppearance({ design: 'celadon', layout: 'recommended', theme: 'light' })", scope)
  assert.equal(fields.get('design-choice')?.value, 'celadon')
  assert.equal(fields.get('layout-choice')?.value, 'recommended')
  assert.equal(fields.get('appearance-theme-choice')?.value, 'light')
  assert.equal(fields.get('design-caption')?.textContent, '青瓷极简 · 办旨工作台 · 推荐')
})

test('设置栏目切换保留输入与阅读位置，隐藏字段出错先展示所属栏目', () => {
  const source = readFileSync(new URL('app.js', root), 'utf8')
  const sections = ['workspace', 'execution', 'sources'].map(key => ({
    dataset: { settingsSection: key }, hidden: false, input: { value: `草稿-${key}` },
  }))
  const tabs = sections.map(section => ({
    dataset: { value: section.dataset.settingsSection }, tabIndex: -1,
    attributes: {} as Record<string, string>,
    setAttribute(name: string, value: string) { this.attributes[name] = value },
    focus() {},
  }))
  const body = { dataset: {} as Record<string, string>, scrollTop: 0 }
  const panel = {
    querySelectorAll: (selector: string) => selector === '[data-settings-section]' ? sections : tabs,
    querySelector: () => body,
  }
  const scope = vm.createContext({
    $: (id: string) => id === 'overlay-root' ? { querySelector: () => panel } : null,
    settingsScroll: new Map(),
  })
  const start = source.indexOf('  function selectSettingsSection(')
  const end = source.indexOf('  function openSettings()', start)
  assert.ok(start >= 0 && end > start)
  vm.runInContext(source.slice(start, end), scope)
  const select = (key: string) => { scope.key = key; vm.runInContext('selectSettingsSection(key)', scope) }
  select('workspace')
  body.scrollTop = 120
  select('execution')
  body.scrollTop = 260
  select('workspace')
  assert.equal(body.scrollTop, 120)
  assert.equal(sections[1].hidden, true)
  assert.equal(tabs[0].attributes['aria-selected'], 'true')
  assert.equal(tabs[0].tabIndex, 0)
  assert.equal(tabs[1].tabIndex, -1)
  assert.equal(sections[1].input.value, '草稿-execution')
  select('workspace')
  assert.equal(body.scrollTop, 120, '重复选择不重置阅读位置')
  select('unknown')
  assert.equal(body.dataset.settingsActive, 'workspace')
  select('execution')
  assert.equal(body.scrollTop, 260)
  let focused = false
  scope.form = { querySelectorAll: () => [{
    disabled: false, readOnly: false, required: true, value: '', id: 'settings-cwd',
    validity: { tooLong: false }, checkValidity: () => false,
    setAttribute() {}, removeAttribute() {}, closest: () => sections[0],
    focus() { assert.equal(sections[0].hidden, false); focused = true },
  }] }
  const validationStart = source.indexOf('  function validateForm(')
  const validationEnd = source.indexOf("  document.addEventListener('invalid'", validationStart)
  assert.ok(validationStart >= 0 && validationEnd > validationStart)
  vm.runInContext(source.slice(validationStart, validationEnd), scope)
  assert.equal(vm.runInContext('validateForm(form)', scope), false)
  assert.equal(focused, true)
  assert.equal(body.dataset.settingsActive, 'workspace')
})

// 直接运行共用朝报渲染器；只检查内容/动作合同，不模拟浏览器布局。
function morningHarness() {
  const clicks: ((event: unknown) => void)[] = []
  let requests = 0
  const scope = vm.createContext({
    Date, console, queueMicrotask, location: { hash: '#settings' },
    setTimeout: () => 0, clearTimeout: () => {},
    document: { hidden: false, visibilityState: 'visible', addEventListener: (name: string, fn: (event: unknown) => void) => { if (name === 'click') clicks.push(fn) } },
    addEventListener: () => {},
  })
  scope.window = scope
  for (const file of ['shared.js', 'status.js', 'records.js', 'mock.js']) {
    vm.runInContext(readFileSync(new URL(file, root), 'utf8'), scope)
  }
  vm.runInContext('snapshot = { morning: NPCMock.morning }; NPCAPI = { read: () => snapshot }', scope)
  let respond: () => Promise<unknown> = async () => ({ morning: scope.snapshot.morning })
  scope.NPCAPI.morning = async (action: string) => {
    assert.equal(action, 'refresh')
    requests++
    return respond()
  }
  vm.runInContext(readFileSync(new URL('morning.js', root), 'utf8'), scope)
  return {
    scope, requests: () => requests,
    page: () => scope.NPCMorning.page() as string,
    settings: () => scope.NPCMorning.sourceSettings() as string,
    filter: (id: string) => clicks.forEach(fn => fn({ target: { closest: () => ({ dataset: { morning: 'filter', id } }) } })),
    route: (active: boolean) => scope.NPCMorning.syncRoute(active),
    respond: (fn: () => Promise<unknown>) => { respond = fn },
    settle: () => new Promise<void>(resolve => setImmediate(resolve)),
  }
}

test('朝报御览只留标题、朝堂说明与分类，筛选保留原文且不请求', () => {
  const h = morningHarness()
  const html = h.page()
  assert.ok(html.includes('汇天下见闻，摘时事要旨，呈御前一览。'))
  assert.ok(!html.includes('朝报源设置'))
  assert.ok(!html.includes('href="#settings"'))
  assert.ok(!html.includes('data-morning="refresh"'))
  assert.ok(!html.includes('data-morning="retry"'))
  assert.ok(!html.includes('morning-table'))
  assert.ok(!html.includes('morning-mark'))
  assert.ok(!html.includes('个源失败'))
  assert.ok(!html.includes('部分源失败'))
  assert.ok(!html.includes('morning-head'))
  assert.ok(!html.includes('<p class="eyebrow">天下要闻</p>'), '页头不重复当前栏目')
  assert.ok(!html.includes('最近成功采集'))
  assert.ok(!html.includes('RSS/Atom'))
  assert.ok(!html.includes(h.scope.snapshot.morning.generatedAt))
  h.filter('ai')
  const filtered = h.page()
  assert.ok(filtered.includes('国产开源推理框架发布新版本'))
  assert.ok(!filtered.includes('北方多地启动供暖保障'))
  assert.equal(h.requests(), 0)
})

test('朝廷设置来源表完整显示地址、中文分类与失败原文，不提供虚假保存', () => {
  const h = morningHarness()
  const html = h.settings()
  assert.ok(html.includes('<h2>朝报源</h2>'))
  assert.ok(html.includes('https://example.com/rss/oschina'))
  assert.ok(html.includes('超时（8000ms）'))
  assert.ok(html.includes('政治'))
  assert.ok(html.includes('3/4 源可用'))
  assert.ok(html.includes('暂不支持编辑地址或增删来源'))
  assert.ok(html.includes('href="#morning"'))
  assert.ok(!html.includes('<details'))
  assert.ok(!html.includes('<input'))
  assert.ok(!html.includes('type="submit"'))
  h.scope.snapshot = {}
  assert.ok(h.settings().includes('尚无来源采集记录'))
  assert.equal(h.requests(), 0)
})

test('朝报全源失败仍可读旧报，源健康与时刻只在设置中保留', () => {
  const h = morningHarness()
  vm.runInContext(`snapshot.morning.status = 'failed';
    snapshot.morning.generatedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    snapshot.morning.lastAttemptAt = new Date().toISOString();
    snapshot.morning.note = '本次采集失败，保留旧报';
    snapshot.morning.sources.forEach(s => { s.ok = false })`, h.scope)
  const html = h.page()
  assert.ok(!html.includes('最近成功采集'))
  assert.ok(!html.includes('已陈旧'))
  assert.ok(!html.includes('最近尝试'))
  assert.ok(html.includes('本次未得新报，暂呈旧报。'))
  assert.ok(html.includes('北方多地启动供暖保障'))
  assert.ok(!html.includes('个源失败'))
  assert.ok(h.settings().includes('已陈旧'))
  assert.ok(h.settings().includes('0/4 源可用'))
})

test('进入朝报菜单采集一次，同页重绘不采集，离页再入重新采集', async () => {
  const h = morningHarness()
  h.route(true)
  await h.settle()
  assert.equal(h.requests(), 1)
  for (let i = 0; i < 5; i++) { h.route(true); h.page() }
  h.filter('ai')
  await h.settle()
  assert.equal(h.requests(), 1)
  h.route(false)
  h.route(true)
  await h.settle()
  assert.equal(h.requests(), 2)
})

test('朝报离页取消未启动请求，快速再入和在途采集均不并发', async () => {
  const h = morningHarness()
  h.route(true)
  h.route(false)
  await h.settle()
  assert.equal(h.requests(), 0)
  let finish: (value: unknown) => void = () => {}
  h.respond(() => new Promise(resolve => { finish = resolve }))
  h.route(true)
  h.route(false)
  h.route(true)
  await h.settle()
  assert.equal(h.requests(), 1)
  assert.ok(h.page().includes('aria-busy="true"'))
  h.route(false)
  h.route(true)
  await h.settle()
  assert.equal(h.requests(), 1)
  finish({ morning: h.scope.snapshot.morning })
  await h.settle()
  assert.ok(h.page().includes('aria-busy="false"'))
})

test('朝报采集拒绝后不循环请求，保留旧报，无缓存时无按钮空态', async () => {
  const h = morningHarness()
  h.respond(async () => { throw new Error('无会话') })
  h.route(true)
  await h.settle()
  assert.ok(h.page().includes('暂呈旧报'))
  h.route(true)
  await h.settle()
  assert.equal(h.requests(), 1)
  h.scope.snapshot = {}
  h.route(false)
  h.route(true)
  await h.settle()
  const html = h.page()
  assert.ok(html.includes('请先在宿主择定工作区并打开会话'))
  assert.ok(!html.includes('<button'))
  assert.equal(h.requests(), 2)
})

// 原型运行于独立 VM；这里只描述回归用到的接口，不混用真实台账类型。
type Document = { type: string; text: string }
type Artifact = { id: string; content: string }
type Verification = { version: string; result: string; targets: unknown[]; id?: string; actor?: string; command?: string; output?: string }
type Attempt = {
  id: string; state: string; docs: Document[]; artifacts: Artifact[]
  verification: Verification; incomplete?: boolean; finishedAt: string
  end: string; output: string; input: { requirement: string }; role?: string; source?: string; events?: Entry[]
}
type Node = {
  id: string; kind: string; version: string; artifacts: Artifact[]
  attempts?: Attempt[]; latestAttempt?: string; verification?: Verification | null; role?: string; events?: Entry[]
}
type Round = { n: number; nodes: Node[] }
type Acceptance = {
  state: string; evidenceNotice?: string; evidenceHistory?: unknown[]
  evidenceRef?: { version: string; attempt: string; round: number; node: string }
}
type Entry = {
  id: string; type: string; task: string; action: string; timestamp: string
  node: string; actor: string; attempt: string; version: string; round: number
  result: string; report: string; record: Attempt; context: { stop: { kind: string } }
}
type Ledger = { version: number; entries: Entry[]; undated: (Omit<Entry, 'timestamp'> & { timestamp: null })[] }
type LedgerGroup = {
  rounds: { round: Round; nodes: ({ node: Node; position: number } & Pick<Ledger, 'entries' | 'undated'>)[] }[]
  unassigned: Pick<Ledger, 'entries' | 'undated'>
}
type PrototypeTask = {
  id: string; status: string; requirement: string; rounds: Round[]
  tier: string; requestedGrade?: string
  acceptance: Acceptance[]; stop: { kind: string }; delivery: string
}
type Snapshot = { tasks: PrototypeTask[]; audit: Entry[] }
type RenderHelpers = {
  esc(value: unknown): string
  icon(): string
  button(action: string, text: string, style: unknown, icon: unknown, attrs: string): string
}
type PrototypeApi = {
  createTask(input: { requirement: string; role: string; cwd: string; scenario: string; mode: string; requestedGrade?: string }): Promise<PrototypeTask>
  taskAction(id: string, action: string, options?: { confirmed?: boolean; tier?: string }): Promise<unknown>
  run(id: string, callback: () => void): Promise<void>
  read(): Snapshot
  exportTask(id: string): { id: string; schemaVersion: number; audit: Entry[]; settings?: unknown; ledger: Ledger }
}
type PrototypeScope = {
  NPCShared: {
    nodeArchive(node: Node, attempt?: Partial<Attempt> | null): Node & {
      input: { source: string; requirement: string }; docs: Document[]; history: unknown[]
      output: string; start: string; end: string
    }
    nodeArchiveGroups(task: PrototypeTask, nodeId: string): { round: Round; node: Node }[]
    nodeArchiveRows(node: Node): { key: string; ordinal: number | null; attempt: Attempt | null; node: Node }[]
  }
  NPCAPI: PrototypeApi
  NPCRecords: { resolveEvidence(task: PrototypeTask, acceptance: Acceptance): unknown }
  NPCLedger: {
    collect(task: PrototypeTask, audit: Entry[]): Ledger
    group(task: PrototypeTask, ledger: Ledger): LedgerGroup
    render(task: PrototypeTask, audit: Entry[], helpers: RenderHelpers): string
  }
  NPCRecommended: {
    acceptanceRows(task: PrototypeTask, round: Round, helpers: RenderHelpers): string
    board(state: { data: { tasks: unknown[]; audit: unknown[]; storageWarning: string }; rows: unknown[]; boardId: string; filter: string; query: string }, helpers: unknown): string
  }
}

function required<T>(value: T | null | undefined): T {
  assert.ok(value != null, '回归所需的原型记录或回调缺失')
  return value
}

function harness(saved?: string) {
  let stored = saved
  const timers: (() => void)[] = []
  const scope = vm.createContext({
    addEventListener: () => {},
    console, Date, setTimeout: (callback: () => void, ms: number) => {
      if (ms === 650) timers.push(callback)
      else queueMicrotask(callback)
    },
    localStorage: { getItem: () => stored || null, setItem: (_: string, value: string) => { stored = value } }
  })
  scope.window = scope
  for (const file of ['shared.js', 'status.js', 'records.js', 'mock.js', 'ledger.js', 'recommended.js', 'layouts.js', 'role-prompts.js', 'api.js']) {
    const url = new URL(file, root)
    if (existsSync(url)) vm.runInContext(readFileSync(url, 'utf8'), scope)
  }
  const prototype = scope as vm.Context & PrototypeScope
  return { api: prototype.NPCAPI, records: prototype.NPCRecords, ledger: prototype.NPCLedger, ui: prototype.NPCRecommended, shared: prototype.NPCShared, scope, stored: () => stored, timers }
}
// 调用实际节点渲染函数检查正文关联；不模拟浏览器布局或视觉验收。
function renderNode(h: ReturnType<typeof harness>, t: PrototypeTask, node: Node, round: number, tab: string) {
  const scope = h.scope
  let html = '', opened = false
  const body = { dataset: {} as Record<string, string>, querySelectorAll: () => [] }
  const navigationPanel = { querySelector: () => ({ disabled: false, title: '' }), contains: () => false }
  scope.document = { activeElement: null }
  scope.state = { drawerTab: tab, drawer: null }
  scope.taskById = (id: string) => id === t.id ? t : null
  scope.$ = () => ({ querySelector: (selector: string) => !opened ? null : selector.includes('drawer-body') ? body : selector === '.node-detail-panel' ? navigationPanel : null })
  scope.openOverlay = (content: string) => { html = content; opened = true }
  scope.taskDetailReturn = null
  scope.esc = vm.runInContext('NPCShared.esc', scope)
  scope.icon = () => ''
  scope.statusText = (info: { label: string }) => String(info.label)
  scope.acceptanceStatus = vm.runInContext('(item => NPCStatus.get("acceptance", item.state))', scope)
  scope.recordTime = (value: string) => value || '日期缺失'
  scope.button = (action: string, label: string, _icon: string, _style: string, attrs: string) =>
    `<button data-action="${action}" ${attrs}>${label}</button>`
  scope.courtWording = scope.rememberDisclosures = scope.restoreDisclosures = () => {}
  scope.requestAnimationFrame = (callback: () => void) => callback()
  scope.toast = (message: string) => { throw new Error(message) }
  const source = readFileSync(new URL('app.js', root), 'utf8')
  const navigationStart = source.indexOf('  function detailNavigation(')
  const navigationEnd = source.indexOf('  function taskDetail(', navigationStart)
  assert.ok(navigationStart >= 0 && navigationEnd > navigationStart)
  vm.runInContext(source.slice(navigationStart, navigationEnd), scope)
  const start = source.indexOf('  function nodeDetailArchive(')
  const end = source.indexOf('  async function perform(', start)
  assert.ok(start >= 0 && end > start)
  vm.runInContext(source.slice(start, end), scope)
  scope.testNodeArgs = [t.id, node.id, round]
  vm.runInContext('drawNode(...testNodeArgs)', scope)
  return html
}
const task = async (h: ReturnType<typeof harness>) => h.api.createTask({ requirement: '验证办差留档', role: '中书令', cwd: '/demo', scenario: 'success', mode: 'draft' })

test('旧办差缺字段时不借用今日输入、公文、成果或核验', async () => {
  const h = harness()
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  await finish(h, t.id)
  const current = required(h.api.read().tasks.find(x => x.id === t.id)).rounds[0].nodes[2]
  const before = JSON.stringify(current)
  const archive = h.shared.nodeArchive(current, { id: 'old', state: 'blocked', finishedAt: '2026-11-20T00:00:00Z' })
  assert.equal(archive.id, current.id)
  assert.equal(archive.input.source, 'missing')
  assert.equal(archive.input.requirement, '')
  assert.equal(archive.role, '未记载')
  assert.equal(archive.version, '未记载')
  assert.equal(archive.docs.length + archive.artifacts.length + archive.history.length, 0)
  assert.equal(archive.verification, null)
  assert.equal(archive.output, '')
  assert.equal(archive.end, '2026-11-20T00:00:00Z')
  const saved = required(current.attempts)[0]
  const projected = h.shared.nodeArchive(current, saved)
  assert.equal(projected.output, saved.output)
  assert.equal(projected.input, saved.input)
  assert.equal(projected.docs, saved.docs)
  assert.equal(JSON.stringify(current), before)
  assert.equal(h.shared.nodeArchive(current), current)
})

test('节点档案跨轮按节点身份查阅，不混入同角色的其他节点', async () => {
  const h = harness()
  const t = await h.api.createTask({ requirement: '档案跨轮', role: '中书令', cwd: '/demo', scenario: 'reject', mode: 'auto' })
  await finish(h, t.id)
  const result = required(h.api.read().tasks.find(x => x.id === t.id))
  const current = required(result.rounds[1].nodes.find(n => n.kind === '施工'))
  result.rounds[0].nodes.unshift({ ...current, id: 'other', version: 'other' })
  const before = JSON.stringify(result)
  const groups = h.shared.nodeArchiveGroups(result, current.id)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].round.n, 2)
  assert.equal(groups[1].round.n, 1)
  assert.ok(required(groups[0].node.attempts)[0].id.includes('/R2/'))
  assert.ok(required(groups[1].node.attempts)[0].id.includes('/R1/'))
  assert.equal(h.shared.nodeArchiveGroups(result, 'missing').length, 0)
  assert.equal(JSON.stringify(result), before)
})

test('办差列表保持每次独立原文，按存储顺序编号且不伪造概况执行', async () => {
  const h = harness()
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  await finish(h, t.id)
  const node = required(h.api.read().tasks.find(x => x.id === t.id)).rounds[0].nodes[2]
  const saved = required(node.attempts)[0]
  node.attempts = [{ ...saved, id: 'first', output: '旧回奏' }, { ...saved, id: 'other/E999', output: '新回奏' }]
  const before = JSON.stringify(node)
  const rows = h.shared.nodeArchiveRows(node)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].ordinal, 1)
  assert.equal(rows[1].ordinal, 2)
  assert.equal(rows[0].key, 'first')
  assert.equal(rows[1].key, 'other/E999')
  assert.equal((rows[0].node as Node & { output: string }).output, '旧回奏')
  assert.equal((rows[1].node as Node & { output: string }).output, '新回奏')
  const overviewNode = { ...node, attempts: [], latestAttempt: undefined }
  const overview = h.shared.nodeArchiveRows(overviewNode)
  assert.equal(overview.length, 1)
  assert.equal(overview[0].attempt, null)
  assert.equal(overview[0].ordinal, null)
  assert.equal(overview[0].node, overviewNode)
  assert.equal(JSON.stringify(node), before)
})

test('真实节点渲染按轮次列出全部办差，四栏目保留各轮原文及精确核验入口', async () => {
  const h = harness()
  const t = await h.api.createTask({ requirement: '全部轮次档案', role: '中书令', cwd: '/demo', scenario: 'reject', mode: 'auto' })
  await finish(h, t.id)
  const result = required(h.api.read().tasks.find(x => x.id === t.id))
  const node = required(result.rounds[1].nodes.find(n => n.kind === '施工'))
  const old = required(result.rounds[0].nodes.find(n => n.id === node.id))
  const before = JSON.stringify(result)
  for (const tab of ['input', 'evidence', 'docs', 'activity']) {
    const html = renderNode(h, result, node, 2, tab)
    assert.ok(html.includes('aria-orientation="vertical"'))
    assert.ok(html.includes('data-archive-round="1"') && html.includes('data-archive-round="2"'))
    assert.equal((html.match(/class="ledger-node node-archive-attempt"/g) || []).length, 2)
    assert.ok(!html.includes('<select') && !html.includes('attempt-select'))
    for (const attempt of [...required(old.attempts), ...required(node.attempts)]) {
      assert.ok(html.includes(`data-archive-attempt="${attempt.id}"`))
      if (tab === 'evidence') assert.ok(html.includes(attempt.output))
    }
  }
  const review = required(result.rounds[0].nodes.find(n => n.kind === '初审'))
  const html = renderNode(h, result, review, 1, 'evidence')
  assert.ok(html.includes('查阅被核验成果'))
  assert.ok(html.includes(`data-attempt="${required(old.attempts)[0].id}"`))
  const carried = result.rounds[1].nodes[0]
  const carriedHtml = renderNode(h, result, carried, 2, 'activity')
  assert.ok(carriedHtml.includes('本轮沿用第 1 轮成果，无新办差'))
  assert.ok(carriedHtml.includes('节点概况 · 无新办差'))
  assert.equal(JSON.stringify(result), before)
})

test('朝议网格保留点将锁定，奏对与纪要原文在操作区前集中呈现', () => {
  const h = harness()
  const officials = ['中书令', '礼部尚书', '侍中', '户部尚书', '尚书令', '兵部尚书'].map((name, index) => ({
    id: ['zhongshu', 'libu', 'menxia', 'hubu', 'shangshu', 'bingbu'][index], name, role: '正一品 · 职掌所属', duty: '留存职掌',
    personality: '留存性格', color: '#987654',
  }))
  const session = (phase: string) => ({
    id: `court-${phase}`, phase, officials: officials.slice(0, 2).map(o => o.id),
    round: 1, cursor: 1, maxRounds: 2, createdAt: '2026-11-24T00:00:00Z',
    topic: { title: '布局检验', prompt: '议题缘起原文' },
    statements: [{ name: '中书令', role: '中书省', round: 1, at: '2026-11-24T00:00:00Z', mode: 'local', text: '<奏对原文>', error: '模型不可用' }],
    emperorNotes: [{ text: '上谕原文', at: '2026-11-24T00:00:00Z' }],
    summary: phase === 'concluded' ? { mode: 'local', text: '<纪要原文>' } : null,
  })
  const court = {
    roster: officials.slice().reverse(),
    defaults: officials.slice(0, 2).map(o => o.id),
    positions: Object.fromEntries(officials.map((o, index) => [o.id, { top: Math.floor(index / 2) * 20, left: index % 2 ? 86 : 14 }])),
    topics: [{ title: '预置议题', prompt: '预置缘起' }], sessions: [],
    session: null as ReturnType<typeof session> | null,
  }
  h.scope.document = { addEventListener: () => {} }
  h.scope.NPCAPI = { read: () => ({ court }), court: async () => ({ court }) }
  vm.runInContext(readFileSync(new URL('court.js', root), 'utf8'), h.scope)
  const page = () => vm.runInContext('NPCCourt.page()', h.scope) as string
  const opening = page()
  assert.ok(opening.includes('开殿议事 · 逐官奏对'))
  assert.ok(opening.includes('data-court="guide"') && opening.includes('data-court="duties"'))
  assert.ok(!opening.includes('court-history-list'))
  assert.match(opening, /<section class="court-reference-topics" aria-labelledby="court-reference-title">/)
  assert.ok(!opening.includes('<details') && !opening.includes('data-fold="court-reference-topics"'))
  assert.ok(opening.indexOf('id="court-title"') < opening.indexOf('court-reference-topics'))
  assert.equal((opening.match(/data-court="guide"/g) || []).length, 1)
  assert.ok(opening.indexOf('data-court="guide"') > opening.indexOf('<h2>钦定议题</h2>'))
  assert.ok(opening.includes('court-opening-body') && opening.includes('court-opening-footer'))
  assert.ok(opening.includes('court-officials-grid'))
  assert.ok(opening.includes('data-court="start"'))
  assert.ok(opening.indexOf('data-id="zhongshu"') < opening.indexOf('data-id="menxia"'))
  assert.ok(!/style="left:|style="top:/.test(opening))
  for (const phase of ['running', 'ready', 'concluded']) {
    court.session = session(phase)
    const before = JSON.stringify(court)
    const html = page()
    const seats = [...html.matchAll(/<button[^>]*data-court="toggle"[^>]*>/g)].map(m => m[0])
    assert.equal(seats.length, officials.length)
    assert.ok(seats.every(seat => seat.includes('disabled')))
    assert.ok(html.includes('本场名单已锁定'))
    assert.ok(html.includes('&lt;奏对原文&gt;') && html.includes('降级缘由：模型不可用'))
    assert.ok(html.indexOf('上谕原文') < html.indexOf('court-session-footer'))
    assert.ok(html.includes(`data-scroll="court-says-court-${phase}"`))
    if (phase === 'concluded') {
      assert.ok(html.indexOf('&lt;纪要原文&gt;') < html.indexOf('court-session-footer'))
      assert.ok(!html.includes('data-court="advance"') && html.includes('data-court="new"'))
    } else if (phase === 'ready') {
      assert.ok(!html.includes('data-court="advance"') && !html.includes('data-court="auto"'))
      assert.match(html, /class="button primary" data-court="conclude"/)
      assert.ok(html.includes('待散朝') && !html.includes('奏对已齐 · 待散朝归拢纪要'))
      assert.ok(html.includes('court-note-controls'))
    } else {
      assert.ok(html.includes('候奏：礼部尚书') && html.includes('复制议政记录'))
    }
    assert.ok(html.includes('court-round-record') && html.includes('议题缘起'))
    assert.ok(!html.includes('court-say-avatar') && html.includes('court-source-notes'))
    assert.ok(!html.includes('<details') && !html.includes('data-fold='))
    assert.ok(html.includes('亲奏') || html.includes('拟对'))
    assert.equal(JSON.stringify(court), before)
  }
  court.session = session('ready')
  const first = court.session.statements[0]
  court.session.statements.push({ ...first, name: '侍中', text: '<第二条原文>' })
  const merged = page()
  assert.equal((merged.match(/降级缘由：模型不可用/g) || []).length, 1)
  assert.ok(merged.includes('侍中（') && merged.includes('&lt;第二条原文&gt;'))
  court.session.statements.push({ ...first, mode: 'llm', name: '尚书令' })
  assert.equal((page().match(/降级缘由：模型不可用/g) || []).length, 2, '不同模式不合并错误来源')
})
test('往期列表与正文替换同一抽屉，返回保留位置，过期读取不覆盖', async () => {
  const h = harness()
  const listeners = new Map<string, (event?: unknown) => Promise<void> | void>()
  h.scope.document = { addEventListener: (name: string, callback: (event?: unknown) => Promise<void> | void) => listeners.set(name, callback) }
  type Panel = { html: string; body: { scrollTop: number }; querySelector: () => { scrollTop: number } }
  const panelOf = (html: string): Panel => ({ html, body: { scrollTop: 0 }, querySelector() { return this.body } })
  let panel: Panel | null = null
  let opens = 0
  h.scope.NPCOverlay = {
    open(html: string) { listeners.get('npc-overlay-change')?.(); opens += 1; panel = panelOf(html) },
    panel: () => panel,
    replace(content: string | Panel) { panel = typeof content === 'string' ? panelOf(content) : content },
  }
  vm.runInContext(readFileSync(new URL('court.js', root), 'utf8'), h.scope)
  const click = async (action: string, id?: string, focused?: () => void) => {
    const target = { dataset: { court: action, id }, disabled: false, focus: focused || (() => {}) }
    await listeners.get('click')?.({ preventDefault() {}, target: { closest: () => target } })
  }
  await click('history')
  const list = required<Panel>(panel)
  assert.ok(list.html.includes('漕运亏空追补'))
  assert.ok(!list.html.includes('北境烽燧增修'), '在议场次不列为往期')
  list.body.scrollTop = 160
  let restored = false
  await click('history-detail', 'COURT-1', () => { restored = true })
  assert.equal(opens, 1, '二级不再 open 外层')
  assert.ok(required<Panel>(panel).html.includes('先查仓吏，再议追赔'))
  assert.ok(!required<Panel>(panel).html.includes('data-court="advance"'))
  assert.ok(!required<Panel>(panel).html.includes('边事不可缓'))
  await click('history-back')
  assert.equal(panel, list)
  assert.equal(list.body.scrollTop, 160)
  assert.ok(restored)
  const originalApi = h.scope.NPCAPI
  let resolveRead: (value: unknown) => void = () => {}
  h.scope.NPCAPI = { ...originalApi, court: () => new Promise(resolve => { resolveRead = resolve }) }
  const pending = click('history-detail', 'COURT-1')
  await click('history-back')
  resolveRead({ session: { id: 'COURT-1' } })
  await pending
  assert.equal(panel, list, '返回后过期读取不覆盖列表')
  const closing = click('history-detail', 'COURT-1')
  listeners.get('npc-overlay-change')?.()
  panel = null
  resolveRead({ session: { id: 'COURT-1' } })
  await closing
  assert.equal(panel, null, '关闭后不再打开弹层')
})

test('原型补齐名册不重置旧名单，散朝原文独立留档且不借用当前场次', async () => {
  const first = harness()
  const saved = JSON.parse(JSON.stringify(first.api.read()))
  saved.court.roster = saved.court.roster.slice(0, 6)
  saved.court.roster[0].duty = '自订职掌'
  saved.court.defaults = ['hubu', 'menxia']
  saved.court.sessions.push({ id: 'old-summary', topic: { title: '只存摘要' }, phase: 'concluded', statements: 2 })
  const h = harness(JSON.stringify(saved))
  const before = vm.runInContext('NPCAPI.read().court', h.scope)
  assert.equal(before.roster.length, 13)
  assert.equal(before.roster[0].duty, '自订职掌')
  assert.deepEqual(Array.from(before.defaults), ['hubu', 'menxia'])
  const api = h.scope.NPCAPI
  await assert.rejects(api.court('view', { sessionId: 'old-summary' }), /未留档/)
  await api.court('conclude')
  const original = JSON.stringify((await api.court('view', { sessionId: 'COURT-2' })).session)
  await api.court('start', { title: '下一议', officials: ['taishi', 'hanlin'] })
  const result = await api.court('view', { sessionId: 'COURT-2' })
  assert.equal(JSON.stringify(result.session), original)
  assert.equal(result.court, undefined)
  assert.equal(api.read().court.session.topic.title, '下一议')
  assert.ok((await api.court('markdown', { sessionId: 'COURT-2' })).markdown.includes('边事不可缓'))
})
test('开殿班列仅皇帝居中、默认九席，按需召外协并锁定本场名单', async () => {
  const h = harness()
  const listeners = new Map<string, (event: unknown) => unknown>()
  let opened = false, owner = 's1', overlays = 0, focused = false
  const trigger = {
    attrs: {} as Record<string, string>,
    getBoundingClientRect: () => ({ top: 80, bottom: 112, right: 760 }),
    setAttribute(key: string, value: string) { this.attrs[key] = value },
    querySelector: () => null,
    focus() { focused = true },
  }
  const popup = {
    id: '', className: '', innerHTML: '', dataset: {} as Record<string, string>,
    attrs: {} as Record<string, string>, style: {} as Record<string, string>,
    offsetWidth: 380, offsetHeight: 280,
    setAttribute(key: string, value: string) { this.attrs[key] = value },
    addEventListener() {}, querySelector: () => trigger,
    matches: () => opened, showPopover() { opened = true }, hidePopover() { opened = false },
  }
  const api = h.scope.NPCAPI
  h.scope.NPCAPI = { ...api, read: () => ({ ...api.read(), courtContext: { sessionId: owner } }) }
  h.scope.document = {
    addEventListener: (name: string, callback: (event: unknown) => unknown) => listeners.set(name, callback),
    querySelector: () => trigger, createElement: () => popup, body: { append() {} },
  }
  h.scope.addEventListener = () => {}
  h.scope.innerWidth = 800
  h.scope.innerHeight = 600
  h.scope.NPCOverlay = { open() { overlays++ }, panel: () => null }
  vm.runInContext(readFileSync(new URL('court.js', root), 'utf8'), h.scope)
  await api.court('conclude')
  await api.court('start', { title: '开殿布局', officials: ['zhongshu', 'menxia'] })
  const html = vm.runInContext('NPCCourt.page()', h.scope) as string
  assert.equal((html.match(/data-court="toggle"/g) || []).length, 9)
  assert.ok(!html.includes('data-id="taishi"') && !html.includes('data-court="recruit"'))
  assert.ok(html.includes('court-aisle') && !html.includes('court-seat-group'))
  assert.ok(html.includes('<b>皇帝</b>') && !html.includes('data-id="taizi"') && !html.includes('储君'))
  assert.match(html, /data-id="zhongshu"[\s\S]*?--seat-row:1;--seat-column:1/)
  assert.match(html, /data-id="menxia"[\s\S]*?--seat-row:1;--seat-column:3/)
  assert.ok(!html.includes('style="left:'))
  const click = async (action: string, id?: string) => {
    await listeners.get('click')?.({ preventDefault() {}, target: { closest: () => ({ dataset: { court: action, id }, disabled: false }) } })
  }
  await click('guide')
  assert.equal(popup.attrs.popover, 'auto')
  assert.ok(opened && focused)
  assert.equal(popup.style.left, '380px')
  assert.equal(popup.style.top, '120px')
  assert.equal(overlays, 0)
  assert.ok(popup.innerHTML.includes('在途奏对'))
  await click('guide')
  assert.equal(opened, false)
  await click('duties')
  assert.equal(popup.dataset.kind, 'duties')
  assert.equal((popup.innerHTML.match(/class="court-duty"/g) || []).length, 12)
  assert.ok(!popup.innerHTML.includes('太子'))
  await click('help-close')
  assert.equal(opened, false)
  assert.equal(trigger.attrs['aria-expanded'], 'false')
  await click('guide')
  owner = 's2'
  vm.runInContext('NPCCourt.syncOverlay()', h.scope)
  assert.equal(opened, false, '来源变化不继续展示旧职掌浮层')
  await click('recruit')
  assert.equal(opened, false, '已开殿不能召外协')
  await api.court('conclude')
  await click('new')
  const render = () => vm.runInContext('NPCCourt.page()', h.scope) as string
  assert.equal((render().match(/data-court="topic"/g) || []).length, 2)
  assert.ok(!render().includes('data-index="2"') && !render().includes('data-fold="court-reference-topics"'))
  assert.equal((render().match(/data-court="toggle"/g) || []).length, 9)
  assert.ok(render().includes('data-court="recruit"'))
  await click('recruit')
  assert.ok(opened)
  assert.equal((popup.innerHTML.match(/class="court-guest-choice"/g) || []).length, 3)
  await click('toggle', 'taishi')
  assert.ok(opened, '点选不关闭浮层或要求确认')
  assert.equal(trigger.attrs['aria-pressed'], 'true')
  assert.equal((render().match(/data-court="toggle"/g) || []).length, 10)
  assert.ok(render().indexOf('data-id="taishi"') > render().indexOf('data-id="gongbu"'))
  await click('toggle', 'taishi')
  assert.equal(trigger.attrs['aria-pressed'], 'false')
  assert.ok(!render().includes('data-id="taishi"'))
  await api.court('start', { title: '旧场外协', officials: ['zhongshu', 'taishi', 'hanlin'] })
  const locked = render()
  assert.ok(locked.includes('data-id="taishi"') && locked.includes('data-id="hanlin"'))
  assert.ok(!locked.includes('data-id="yushi"') && !locked.includes('data-court="recruit"'))
  await click('toggle', 'hanlin')
  assert.equal(render(), locked, '本场外协名单不能被席位操作修改')
})
async function finish(h: ReturnType<typeof harness>, id: string, changed: () => void = () => {}) {
  let done = false
  const run = h.api.run(id, changed).then(() => { done = true })
  while (!done) {
    h.timers.shift()?.()
    await new Promise(resolve => setImmediate(resolve))
  }
  await run
}

test('暂缓续办保存两次执行且旧档案不变，刷新后仍可读取', async () => {
  const h = harness()
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  const running = h.api.run(t.id, () => {})
  await h.api.taskAction(t.id, 'stop')
  required(h.timers.shift())()
  await running
  const stopped = required(h.api.read().tasks.find(x => x.id === t.id)).rounds[0].nodes[0]
  assert.equal(stopped.attempts?.length, 1)
  assert.equal(stopped.attempts[0].state, 'blocked')
  const old = JSON.stringify(stopped.attempts[0])
  await h.api.taskAction(t.id, 'resume', { confirmed: true })
  await finish(h, t.id)
  const current = required(h.api.read().tasks.find(x => x.id === t.id)).rounds[0].nodes[0]
  assert.ok(current.attempts)
  assert.equal(current.attempts.length, 2)
  assert.equal(JSON.stringify(current.attempts[0]), old)
  assert.notEqual(current.attempts[0].id, current.attempts[1].id)
  assert.equal(required(required(harness(h.stored()).api.read().tasks.find(x => x.id === t.id)).rounds[0].nodes[0].attempts).length, 2)
  const db = h.api.read()
  const ledger = h.ledger.collect(required(db.tasks.find(x => x.id === t.id)), db.audit)
  const attempts = ledger.entries.filter(e => e.node === 'N1' && e.type === 'execution')
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].actor, '用户')
  assert.equal(attempts[0].context.stop.kind, 'user')
  assert.notEqual(attempts[0].attempt, attempts[1].attempt)
})

test('封驳重做保留旧公文与负证据，验收仅关联最终版本', async () => {
  const h = harness()
  const t = await h.api.createTask({ requirement: '封驳测试', role: '中书令', cwd: '/demo', scenario: 'reject', mode: 'auto' })
  let frozenRound = ''
  await finish(h, t.id, () => {
    const current = required(h.api.read().tasks.find(x => x.id === t.id))
    if (current.rounds.length === 2 && !frozenRound) frozenRound = JSON.stringify(current.rounds[0])
  })
  const result = required(h.api.read().tasks.find(x => x.id === t.id))
  const oldBuild = required(result.rounds[0].nodes.find(n => n.kind === '施工'))
  const build = required(result.rounds.at(-1)!.nodes.find(n => n.kind === '施工'))
  const review = required(result.rounds[0].nodes.find(n => n.kind === '初审'))
  assert.ok(review.attempts)
  assert.equal(result.rounds.length, 2)
  assert.equal(result.rounds[1].n, 2)
  assert.ok(frozenRound)
  assert.equal(JSON.stringify(result.rounds[0]), frozenRound, '返工不得改写已封驳轮次')
  assert.equal(result.rounds[1].nodes[0].attempts?.length, 0, '沿用前置节点不得伪造新执行')
  assert.equal(oldBuild.attempts?.length, 1)
  assert.equal(build.attempts?.length, 1)
  assert.ok(required(oldBuild.attempts)[0].docs.some(d => d.type === '回奏'))
  assert.ok(required(build.attempts)[0].id.includes('/R2/'))
  assert.equal(review.attempts[0].state, 'rejected')
  assert.ok(review.attempts[0].docs.some(d => d.type === '封驳' && d.text.includes('边界输入')))
  assert.equal(review.attempts[0].verification.result, 'fail')
  for (const a of result.acceptance) {
    assert.ok(a.evidenceRef)
    assert.equal(a.evidenceRef.version, 'v2')
    assert.equal(a.evidenceRef.round, 2)
    assert.ok(h.records.resolveEvidence(result, a))
  }
  const a = result.acceptance[0]
  build.version = 'v3'
  assert.equal(h.records.resolveEvidence(result, a), null)
})

test('单旨档案保留暂缓、续办、封存及撤旨记录，受理后改级拒绝且不混入其他旨意', async () => {
  const h = harness()
  const t = await task(h)
  await assert.rejects(h.api.taskAction(t.id, 'tier', { tier: 'L' }), /下旨|人工改级/)
  await h.api.taskAction(t.id, 'stop')
  await h.api.taskAction(t.id, 'resume', { confirmed: true })
  await h.api.taskAction(t.id, 'archive')
  await h.api.taskAction(t.id, 'cancel')
  assert.equal(typeof h.api.exportTask, 'function')
  const archive = h.api.exportTask(t.id)
  assert.equal(archive.id, t.id)
  assert.equal(archive.schemaVersion, 2)
  assert.ok(archive.audit.every(e => e.task === t.id))
  for (const action of ['叫停', '恢复', '归档', '取消']) assert.ok(archive.audit.some(e => e.action === action))
  assert.equal(archive.audit.some(e => e.action === '改级'), false)
  assert.ok(archive.audit.every(e => e.id && e.timestamp))
  assert.equal(archive.settings, undefined)
})

test('旧存储不将缺少版本关联的通过结论伪造为新证据', () => {
  const h = harness()
  const old = h.api.read()
  const t = required(old.tasks.find(t => t.status === 'delivered'))
  t.acceptance.forEach(a => { delete a.evidenceRef; delete a.evidenceHistory })
  t.rounds.forEach(r => r.nodes.forEach(n => { delete n.attempts; delete n.latestAttempt }))
  const loaded = required(harness(JSON.stringify(old)).api.read().tasks.find(x => x.id === t.id))
  assert.ok(loaded.acceptance.every(a => a.state === 'todo' && a.evidenceNotice))
  assert.ok(required(loaded.rounds[0].nodes[0].attempts)[0].incomplete)
})

test('预置验收和概览入口准确携带轮次、节点及办差标识', () => {
  const h = harness()
  const t = required(h.api.read().tasks.find(x => x.id === 'TASK-024'))
  const helpers: RenderHelpers = {
    esc: value => String(value ?? ''), icon: () => '',
    button: (_, text, __, ___, attrs) => `<button ${attrs}>${text}</button>`
  }
  const html = h.ui.acceptanceRows(t, required(t.rounds.at(-1)), helpers)
  for (const a of t.acceptance) {
    assert.ok(a.evidenceRef)
    assert.ok(h.records.resolveEvidence(t, a))
    assert.ok(html.includes(`data-attempt="${a.evidenceRef.attempt}"`))
    assert.ok(html.includes(`data-round="${a.evidenceRef.round}"`))
    assert.ok(html.includes(`data-node="${a.evidenceRef.node}"`))
  }
})

test('总账合并重复事件，按完整时间串起派发、办结、验收与用户动作', async () => {
  const h = harness()
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  await finish(h, t.id)
  await h.api.taskAction(t.id, 'archive')
  assert.equal(typeof h.ledger?.collect, 'function')
  const db = h.api.read()
  const result = required(db.tasks.find(x => x.id === t.id))
  const before = JSON.stringify(db)
  const ledger = h.ledger.collect(result, db.audit)
  assert.equal(JSON.stringify(db), before)
  assert.equal(ledger.entries.filter(e => e.type === 'dispatch').length, 8)
  assert.equal(ledger.entries.filter(e => e.type === 'execution').length, 8)
  assert.equal(ledger.entries.filter(e => e.type === 'acceptance').length, 2)
  for (const action of ['恢复', '模拟交付', '归档']) assert.ok(ledger.entries.some(e => e.action === action))
  assert.equal(required(ledger.entries.find(e => e.action === '模拟交付')).report, result.delivery)
  assert.equal(new Set(ledger.entries.map(e => e.id)).size, ledger.entries.length)
  assert.ok(ledger.entries.every((e, i, all) => !i || Date.parse(all[i - 1].timestamp) <= Date.parse(e.timestamp)))
  assert.ok(ledger.entries.every(e => e.task === t.id))
  const build = required(ledger.entries.find(e => e.node === 'N3' && e.type === 'execution'))
  assert.equal(build.record.input.requirement, result.requirement)
  assert.ok(build.record.output)
  assert.ok(build.record.docs.length)
  assert.ok(build.record.artifacts.length)
})

test('总账保留停办续办的独立办差和全部封驳版本', async () => {
  const h = harness()
  const t = await h.api.createTask({ requirement: '总账封驳测试', role: '中书令', cwd: '/demo', scenario: 'reject', mode: 'auto' })
  await finish(h, t.id)
  const db = h.api.read()
  const result = required(db.tasks.find(x => x.id === t.id))
  assert.equal(typeof h.ledger?.collect, 'function')
  const ledger = h.ledger.collect(result, db.audit)
  const builds = ledger.entries.filter(e => e.node === 'N3' && e.type === 'execution')
  assert.equal(builds.length, 2)
  assert.equal(builds[0].version, 'v1')
  assert.equal(builds[1].version, 'v2')
  assert.equal(builds[0].round, 1)
  assert.equal(builds[1].round, 2)
  assert.notEqual(builds[0].attempt, builds[1].attempt)
  assert.ok(ledger.entries.some(e => e.type === 'execution' && e.record.state === 'rejected'))
  assert.ok(ledger.entries.some(e => e.type === 'acceptance' && e.result === 'fail' && e.version === 'v1'))
  assert.ok(ledger.entries.some(e => e.type === 'acceptance' && e.result === 'pass' && e.version === 'v2'))
})

test('总账不猜测旧日期，跨轮同名节点分开且导出包含同一时间索引', async () => {
  const h = harness()
  assert.equal(typeof h.ledger?.collect, 'function')
  const db = h.api.read()
  const seed = required(db.tasks.find(x => x.id === 'TASK-027'))
  const old = h.ledger.collect(seed, db.audit)
  assert.equal(old.entries.length, 0)
  assert.ok(old.undated.length > 0)
  assert.ok(old.undated.every(e => e.timestamp === null))
  assert.ok(old.undated.some(e => e.round === 1 && e.node === 'N3'))
  assert.ok(old.undated.some(e => e.round === 2 && e.node === 'N3'))
  const t = await task(h)
  await h.api.taskAction(t.id, 'stop')
  const archive = h.api.exportTask(t.id)
  assert.equal(archive.ledger.version, 1)
  assert.ok(archive.ledger.entries.some(e => e.action === '叫停'))
  assert.ok(archive.ledger.entries.every(e => e.task === t.id && !e.record))
})

test('总账依流程顺序分组全部节点，跨轮同名节点和未归属记事不混入', () => {
  const h = harness()
  const db = h.api.read()
  const t = required(db.tasks.find(x => x.id === 'TASK-027'))
  const ledger = h.ledger.collect(t, db.audit)
  const template = required(ledger.undated[0])
  const unknownRound = { ...template, id: 'unknown-round', node: 'N3', round: 999 }
  const unknownNode = { ...template, id: 'unknown-node', node: 'removed-node', round: 2 }
  const missingRound = { ...template, id: 'missing-round', node: 'N3' }
  delete (missingRound as Partial<Pick<Entry, 'round'>>).round
  ledger.undated.push(unknownRound, unknownNode, missingRound)
  const grouped = h.ledger.group(t, ledger)
  const latest = t.rounds.at(-1)!
  assert.equal(grouped.rounds[0].round.n, latest.n)
  let assigned = 0
  for (const { round, nodes } of grouped.rounds) {
    assert.equal(nodes.length, round.nodes.length)
    for (const [i, item] of nodes.entries()) {
      assert.equal(item.position, i + 1)
      assert.equal(item.node.id, round.nodes[i].id)
      const entries = [...item.entries, ...item.undated]
      assigned += entries.length
      assert.ok(entries.every(e => e.round === round.n && e.node === item.node.id))
    }
  }
  const builds = grouped.rounds.map(g => required(g.nodes.find(x => x.node.id === 'N3')))
  assert.ok(builds.every(x => x.undated.length > 0))
  assert.equal(builds[0].position, latest.nodes.findIndex(n => n.id === 'N3') + 1)
  assert.notEqual(builds[0].position, 3, '插入备环境节点后不能从 N3 猜序号')
  for (const e of [unknownRound, unknownNode, missingRound]) {
    assert.ok(grouped.unassigned.undated.some(x => x.id === e.id))
  }
  assert.equal(assigned + grouped.unassigned.entries.length + grouped.unassigned.undated.length, ledger.entries.length + ledger.undated.length)
  assert.equal(ledger.undated.at(-1)!.id, 'missing-round', '分组不能改写原时间索引')
})

test('总账分组头与流程图同源，待派发节点不伪造历史且每条记事只出现一次', () => {
  const h = harness()
  const db = h.api.read()
  const t = required(db.tasks.find(x => x.id === 'TASK-021'))
  const esc = (x: unknown) => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const html = h.ledger.render(t, db.audit, {
    esc, icon: () => '', button: (action, text, _, __, attrs) => `<button data-action="${action}" ${attrs}>${text}</button>`
  })
  const latest = t.rounds.at(-1)!
  for (const n of latest.nodes) {
    assert.ok(html.includes(`data-ledger-node="${n.id}" data-ledger-round="${latest.n}"`))
    assert.ok(html.includes(`<strong>${n.kind}</strong>`))
  }
  assert.ok(html.includes('已停办'), '施工停点须与流程图共享停办定位')
  assert.ok(html.includes('尚未派发，无留存记录。'))
  assert.ok(html.includes('未关联流程节点'))
  const ids = Array.from(html.matchAll(/data-ledger-id="([^"]+)"/g), match => match[1])
  const ledger = h.ledger.collect(t, db.audit)
  assert.equal(ids.length, ledger.entries.length + ledger.undated.length)
  assert.equal(new Set(ids).size, ids.length)
})

test('总账正文安全转义，证据链接指向该次办差', async () => {
  const h = harness()
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  await finish(h, t.id)
  const db = h.api.read()
  const result = required(db.tasks.find(x => x.id === t.id))
  required(result.rounds[0].nodes[2].attempts)[0].output = '<script>不应执行</script>'
  assert.equal(typeof h.ledger?.render, 'function')
  const esc = (x: unknown) => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const html = h.ledger.render(result, db.audit, {
    esc, icon: () => '', button: (action, text, _, __, attrs) => `<button data-action="${action}" ${attrs}>${text}</button>`
  })
  assert.ok(html.includes('办旨总账'))
  assert.ok(html.includes('&lt;script&gt;不应执行&lt;/script&gt;'))
  assert.ok(!html.includes('<script>'))
  assert.ok(html.includes(`data-attempt="${result.rounds[0].nodes[2].latestAttempt}"`))
  assert.ok(html.includes('data-round="1"'))
})

test('预置核验只属于质量节点，旧模板修正不覆盖模拟执行', () => {
  const h = harness()
  const db = h.api.read()
  for (const t of db.tasks) for (const r of t.rounds) for (const n of r.nodes) {
    if (n.verification) {
      assert.ok(['初审', '复审', '验收', '前置评审'].includes(n.kind))
      assert.equal(n.verification.actor, n.role)
    }
  }
  const simple = required(db.tasks.find(x => x.id === 'TASK-028'))
  const direct = simple.acceptance[0] as Acceptance & { evidenceRef?: { actor?: string } }
  assert.ok(direct.evidenceRef)
  assert.equal(direct.evidenceRef.actor, undefined, '没有核验署名时不能借用承办身份')
  const t = required(db.tasks.find(x => x.id === 'TASK-024'))
  const nodes = t.rounds[0].nodes
  const stale = (n: Node): Verification => ({
    id: `${n.latestAttempt}/V1`, version: n.version, result: 'pass', targets: [],
    actor: '刑部尚书', command: 'node --test tests/export.test.js',
    output: '# tests 8\n# pass 8\n# fail 0\n范围比对：2 个任务文件，无越范围改动'
  })
  for (const n of [nodes[0], nodes[1], nodes[4]]) {
    n.verification = stale(n)
    required(n.attempts)[0].verification = stale(n)
  }
  required(nodes[1].attempts)[0].source = 'simulation'
  const loaded = harness(JSON.stringify(db)).api.read()
  const corrected = required(loaded.tasks.find(x => x.id === t.id)).rounds[0].nodes
  assert.equal(corrected[0].verification, null, '立项不保留伪造的独立核验')
  assert.equal(required(corrected[0].attempts)[0].verification, null)
  assert.equal(required(corrected[4].verification).actor, corrected[4].role, '复审核验归属门下')
  assert.equal(required(corrected[1].verification).actor, '刑部尚书', '非预置执行即使匹配文本也不得覆盖')
})

test('立项派发人统一为中书令，旧缓存只修正明确预置派发事件', async () => {
  const h = harness()
  const db = h.api.read()
  const seed = required(db.tasks.find(t => t.id === 'TASK-024'))
  const node = seed.rounds[0].nodes[0]
  for (const snapshot of [node, ...required(node.attempts)]) {
    for (const e of snapshot.events || []) if (e.action === '派发（示例）') e.actor = '尚书令'
  }
  const custom = required(db.tasks.find(t => t.id === 'TASK-026')).rounds[0].nodes[0]
  for (const snapshot of [custom, ...required(custom.attempts)]) {
    for (const e of snapshot.events || []) if (e.action === '派发（示例）') {
      e.actor = '尚书令'
      e.action = '自定义派发'
    }
  }
  const missing = required(db.tasks.find(t => t.id === 'TASK-028')).rounds[0].nodes[0]
  for (const snapshot of [missing, ...required(missing.attempts)]) {
    for (const e of snapshot.events || []) if (e.action === '派发（示例）') e.actor = ''
  }
  const loaded = harness(JSON.stringify(db)).api.read()
  const corrected = required(loaded.tasks.find(t => t.id === seed.id)).rounds[0].nodes[0]
  assert.equal(required(corrected.events?.find(e => e.action === '派发（示例）')).actor, '中书令')
  assert.equal(required(required(corrected.attempts)[0].events?.find(e => e.action === '派发（示例）')).actor, '中书令')
  const customLoaded = required(loaded.tasks.find(t => t.id === 'TASK-026')).rounds[0].nodes[0]
  assert.equal(required(customLoaded.events?.find(e => e.action === '自定义派发')).actor, '尚书令')
  const missingLoaded = required(loaded.tasks.find(t => t.id === 'TASK-028')).rounds[0].nodes[0]
  assert.equal(required(missingLoaded.events?.find(e => e.action === '派发（示例）')).actor, '')
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  await finish(h, t.id)
  const runtime = h.api.read()
  const current = required(runtime.tasks.find(x => x.id === t.id))
  const ledger = h.ledger.collect(current, runtime.audit)
  assert.equal(required(ledger.entries.find(e => e.node === 'N1' && e.type === 'dispatch')).actor, '中书令')
  assert.equal(required(ledger.entries.find(e => e.node === 'N3' && e.type === 'dispatch')).actor, '尚书令')
  const html = h.ledger.render(current, runtime.audit, {
    esc: x => String(x ?? ''), icon: () => '',
    button: (action, text, _, __, attrs) => `<button data-action="${action}" ${attrs}>${text}</button>`
  })
  assert.ok(html.includes('派发人：中书令'))
})

test('身份分别标记，缺失派发人和核验人不从承办角色推测', async () => {
  const h = harness()
  const t = await task(h)
  await h.api.taskAction(t.id, 'resume')
  await finish(h, t.id)
  const db = h.api.read()
  const current = required(db.tasks.find(x => x.id === t.id))
  for (const r of current.rounds) for (const n of r.nodes) {
    n.role = ''
    if (n.verification) n.verification.actor = ''
    for (const e of n.events || []) e.actor = ''
    for (const a of n.attempts || []) {
      a.role = ''
      if (a.verification) a.verification.actor = ''
      for (const e of a.events || []) e.actor = ''
    }
  }
  for (const e of db.audit) if (e.task === t.id) e.actor = ''
  const ledger = h.ledger.collect(current, db.audit)
  assert.ok(ledger.entries.filter(e => e.type === 'dispatch').every(e => !e.actor))
  const html = h.ledger.render(current, db.audit, {
    esc: x => String(x ?? ''), icon: () => '',
    button: (action, text, _, __, attrs) => `<button data-action="${action}" ${attrs}>${text}</button>`
  })
  assert.ok(html.includes('承办：未记载'))
  assert.ok(html.includes('派发人：未记载'))
  assert.ok(html.includes('核验：未记载'))
  assert.ok(!html.includes('派发人：尚书令'))
})

test('看板空状态只画一处，台账为空与筛选无结果给不同出口', () => {
  const h = harness()
  const helpers = {
    esc: (v: unknown) => String(v ?? ''), icon: () => '<svg class="icon"></svg>',
    button: (action: string, text: string, _glyph = '', cls = 'secondary') => `<button class="button ${cls}" data-action="${action}">${text}</button>`,
    badge: () => '<span class="badge"></span>', boardFilters: () => '<div class="rec-filter-tabs"></div>', needsRuling: () => false,
  }
  const state = (rows: unknown[]) => ({ data: { tasks: rows, audit: [], storageWarning: '' }, rows, boardId: '', filter: 'all', query: '' })
  const blank = h.ui.board(state([]), helpers)
  assert.equal((blank.match(/class="empty"/g) ?? []).length, 1)
  assert.ok(blank.includes('还没有旨意'))
  assert.ok(blank.includes('data-action="new"'))
  assert.ok(!blank.includes('rec-preview'))
  const filtered = h.ui.board({ ...state([{ id: 'x', status: 'queued' }]), rows: [], query: '不存在' }, helpers)
  assert.equal((filtered.match(/class="empty"/g) ?? []).length, 1)
  assert.ok(filtered.includes('暂无匹配旨意'))
  assert.ok(filtered.includes('data-action="clear-filter"'))
})

test('百官保留原标题，三省合并筛选且不混入六部或外协', () => {
  const h = harness()
  const source = readFileSync(new URL('app.js', root), 'utf8')
  const start = source.indexOf('  function roles() {')
  const end = source.indexOf('  function settings() {', start)
  assert.ok(start >= 0 && end > start)
  h.scope.state = { roleFilter: '三省', data: { tasks: [] } }
  h.scope.button = (action: string) => `<button data-action="${action}"></button>`
  vm.runInContext('esc = NPCShared.esc; icon = NPCShared.icon', h.scope)
  vm.runInContext(source.slice(start, end), h.scope)
  const render = () => vm.runInContext('roles()', h.scope) as string
  const html = render()
  assert.ok(html.includes('<h1>各司其职，按需编成。</h1>'))
  assert.equal((html.match(/data-action="role-filter"/g) || []).length, 4)
  assert.ok(html.includes('data-value="三省" class="active" aria-pressed="true"'))
  for (const name of ['中书令', '门下侍中', '尚书令']) assert.ok(html.includes(`<span class="role-name">${name}</span>`))
  for (const name of ['工部尚书', '太史令']) assert.ok(!html.includes(`<span class="role-name">${name}</span>`))
  assert.equal((html.match(/class="role-card reveal"/g) || []).length, 3)
  assert.equal((html.match(/data-action="role-config"/g) || []).length, 3)
  assert.equal((html.match(/data-action="new-role"/g) || []).length, 3)
  assert.ok(!html.includes('class="role-model"'))
  assert.ok(!html.includes('跟随来源会话'))
  assert.ok(!html.includes('官方配置'))
  assert.ok(html.includes('<span class="role-name">中书令</span><span class="small">中书省</span>'))
  assert.ok(html.includes('暂无在办关联'))
  h.scope.state.data.tasks = [
    { status: 'running', role: '中书令' },
    { status: 'queued', role: '中书令' },
    { status: 'delivered', role: '中书令' },
  ]
  assert.ok(render().includes('title="仅统计已加载的待办和办理中旨意">在办关联 2 道'))
  h.scope.state.data.tasks = []
  h.scope.state.data.roles = [{ ...h.scope.NPCMock.roles[0], model: null, customized: true }]
  assert.ok(!render().includes('class="role-model"'), '仅修改角色信息不显示模型标记')
  h.scope.state.data.roles[0].model = { provider: '提供方', model: '模型<一>' }
  const customized = render()
  assert.ok(customized.includes('class="role-model" title="提供方 · 模型&lt;一&gt;">模型&lt;一&gt;</span>'))
  delete h.scope.state.data.roles
  h.scope.state.roleFilter = '六部'
  const ministries = render()
  assert.equal((ministries.match(/class="role-card reveal"/g) || []).length, 6)
  assert.ok(!ministries.includes('<span class="role-name">中书令</span>'))
  h.scope.state.roleFilter = '外协'
  assert.ok(render().includes('<span class="role-name">太史令</span>'))
  h.scope.state.roleFilter = 'all'
  assert.equal((render().match(/class="role-card reveal"/g) || []).length, h.scope.NPCMock.roles.length)
})

test('起居注紧凑展示保留原文、来源范围、日期合同和分批，其他奏卷保持原布局', () => {
  const h = harness()
  vm.runInContext(readFileSync(new URL('collection.js', root), 'utf8'), h.scope)
  const source = readFileSync(new URL('app.js', root), 'utf8')
  const start = source.indexOf('  function auditList(')
  const end = source.indexOf('  function roles() {', start)
  h.scope.state = {
    data: { tasks: [{ id: 'T-1', projectId: 'p1', projectName: '三省六部', title: '修复<导出>流程' }], audit: Array.from({ length: 101 }, (_, i) => ({
      at: '12:00:00', timestamp: '2026-11-24T12:00:00Z', action: '封驳',
      actor: '门下侍中', task: 'T-1', detail: `原文 <${i}>\n第二行`,
    })) },
    auditFilter: { query: '', from: '', to: '' }, project: 'all', auditLimit: 100,
  }
  h.scope.button = (action: string, label: string, _icon: string, _style: string, attrs = '') => `<button data-action="${action}" ${attrs}>${label}</button>`
  h.scope.$ = () => null
  h.scope.availableProjects = () => new Map([['p1', '三省六部']])
  h.scope.NPCAPI.audit = () => {}
  vm.runInContext('esc = NPCShared.esc; icon = NPCShared.icon', h.scope)
  vm.runInContext(source.slice(source.indexOf('  function projectFilterButton()'), source.indexOf('  function syncProjectPicker()')), h.scope)
  vm.runInContext(source.slice(start, end), h.scope)
  const render = () => vm.runInContext('auditPage()', h.scope) as string
  const html = render()
  assert.ok(html.includes('<h1>起居注</h1>'))
  assert.ok(!html.slice(0, html.indexOf('class="audit-search-toolbar"')).includes('data-action="export-audit"'))
  assert.equal((html.match(/data-action="export-audit"/g) || []).length, 1)
  assert.ok(html.slice(html.indexOf('class="audit-panel-tools"')).includes('aria-label="导出起居注"'))
  assert.ok(!html.includes('起居留痕'))
  assert.ok(html.includes('class="audit-search-toolbar"'))
  assert.ok(html.includes('data-action="project-picker"'))
  assert.ok(html.includes('data-action="audit-date-picker"'))
  assert.equal((html.match(/data-audit-filter=/g) || []).length, 1)
  assert.equal((html.match(/class="audit-item"/g) || []).length, 100)
  assert.ok(html.includes('显示 100 / 101 条匹配记录'))
  assert.ok(html.includes('不代表全部台账'))
  assert.ok(html.includes('data-action="more-audit"'))
  assert.ok(html.includes('原文 &lt;0&gt;\n第二行'))
  assert.ok(html.includes('class="audit-record-heading"'))
  assert.ok(html.includes('三省六部</span>'))
  assert.ok(html.includes('修复&lt;导出&gt;流程'))
  assert.ok(html.includes('data-action="task-detail" data-id="T-1" aria-label="查阅旨意 T-1"'))
  const other = vm.runInContext('auditList(state.data.audit.slice(0, 1))', h.scope) as string
  assert.ok(!other.includes('class="audit-record-heading"'))
  h.scope.state.auditFilter.from = '2026-11-25'
  const filtered = render()
  assert.ok(filtered.includes('2026/11/25 – 不限'))
  assert.ok(filtered.includes('暂无匹配记录'))
  h.scope.state.auditFilter.from = ''
  h.scope.state.project = ['p1']
  assert.ok(render().includes('显示 100 / 101 条匹配记录'))
  h.scope.state.project = ['unknown']
  assert.ok(render().includes('暂无匹配记录'))
  h.scope.state.project = []
  assert.ok(render().includes('暂无匹配记录'))
  h.scope.state.project = 'all'
  h.scope.state.auditFilter.query = '三省六部'
  assert.ok(render().includes('显示 100 / 101 条匹配记录'))
  h.scope.state.auditFilter.query = '修复<导出>'
  assert.ok(render().includes('显示 100 / 101 条匹配记录'))
  h.scope.state.data.audit.push({ task: 'missing', at: '12:00:00', detail: '归属不明' })
  h.scope.state.auditFilter.query = ''
  const missing = render()
  // 分页扩大仅用于核对最后一条未知关联，不能借用T-1的项目或摘要。
  h.scope.state.auditLimit = 200
  const all = render()
  const unknownStart = all.indexOf('aria-label="关联旨意 missing，未载入"')
  assert.ok(unknownStart >= 0, '未载入关联保留完整编号与可访问说明')
  const unknown = all.slice(unknownStart)
  assert.ok(unknown.includes('missing</span>'))
  assert.ok(unknown.includes('旨意摘要未记载'))
  assert.ok(!unknown.includes('data-action="task-detail"'))
  assert.ok(all.includes('项目未记载'))
  assert.ok(!missing.includes('归属不明'), '保留原有100条分页')
  h.scope.state.auditLimit = 100
  h.scope.state.project = ['p1']
  assert.ok(render().includes('显示 100 / 101 条匹配记录'), '未知记录不猜项目归属')
  const popup = { innerHTML: '', hidePopover: () => {}, focus: () => {}, querySelector: () => ({ focus: () => {} }) }
  h.scope.$ = () => popup
  h.scope.render = () => {}
  // 此夹具只验证日期语义；真实布局与重定位由浏览器回归覆盖。
  h.scope.schedulePickerPosition = () => {}
  vm.runInContext("auditDateMonth = new Date('2026-11-01T00:00:00Z')", h.scope)
  const calendar = vm.runInContext('auditCalendar()', h.scope) as string
  assert.ok(calendar.includes('2026年 11月') && calendar.includes('2026年 12月'))
  assert.ok(!calendar.includes('audit-date-note'))
  vm.runInContext("chooseAuditDay('2026-12-02')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '', '第一次点选不改变已应用范围')
  assert.ok(popup.innerHTML.includes('请选择结束日期'))
  vm.runInContext("chooseAuditDay('2026-11-29')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '2026-11-29')
  assert.equal(h.scope.state.auditFilter.to, '2026-12-02')
  assert.ok((vm.runInContext('auditCalendar()', h.scope) as string).includes('audit-day in-range'))
  vm.runInContext("Date = class extends Date { constructor(value) { super(value ?? '2026-03-01T12:00:00Z') } }; auditDateShortcut('3')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '2026-02-27')
  assert.equal(h.scope.state.auditFilter.to, '2026-03-01')
  vm.runInContext("auditDateShortcut('yesterday')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '2026-02-28')
  assert.equal(h.scope.state.auditFilter.to, '2026-02-28')
  vm.runInContext("auditDateShortcut('7')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '2026-02-23')
  assert.equal(h.scope.state.auditFilter.to, '2026-03-01')
  vm.runInContext("auditDateShortcut('today')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '2026-03-01')
  assert.equal(h.scope.state.auditFilter.to, '2026-03-01')
  vm.runInContext("auditDateShortcut('all')", h.scope)
  assert.equal(h.scope.state.auditFilter.from, '')
  assert.equal(h.scope.state.auditFilter.to, '')
  h.scope.$ = () => null
  assert.ok(render().includes('<span>全部时间</span>'))
})
