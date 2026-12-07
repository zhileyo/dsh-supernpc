import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { stripTypeScriptTypes } from 'node:module'

const app = readFileSync(new URL('../docs/ui-prototype/app.js', import.meta.url), 'utf8')

test('百官与设置使用同一配置弹窗，撤旨直接展示且终态隐藏，无过程改级', () => {
  const scope = vm.createContext({ icon: () => '', NPCShared: { icon: () => '' } })
  scope.window = scope
  vm.runInContext(app.slice(app.indexOf('  function configurationPanel('), app.indexOf('  async function openRoleConfig(')), scope)
  const role = vm.runInContext("roleSheet('<form>官员字段</form>')", scope)
  const settings = vm.runInContext("configurationPanel('朝廷设置', 'settings-dialog-title', '外观字段', 'settings-detail-panel')", scope)
  for (const html of [role, settings]) {
    assert.match(html, /class="drawer /)
    assert.match(html, /class="drawer-heading"/)
    assert.match(html, /data-action="close"/)
    assert.doesNotMatch(html, /class="modal|class="[^"]*role-sheet/)
  }
  scope.NPCAPI = { detail: true }
  scope.NPCUI = { governanceActions: () => '' }
  vm.runInContext(readFileSync(new URL('../docs/ui-prototype/recommended.js', import.meta.url), 'utf8'), scope)
  scope.task = { id: 'one', status: 'stopped', archived: false }
  scope.helpers = {
    esc: String,
    button: (action: string, text: string) => `<button data-action="${action}">${text}</button>`,
  }
  let html = vm.runInContext('NPCRecommended.dossierActions(task, helpers)', scope)
  assert.doesNotMatch(html, /改定品级/)
  assert.doesNotMatch(html, /data-action="change-tier"/)
  assert.ok(html.indexOf('data-action="archive"') < html.indexOf('data-action="cancel"'))
  assert.ok(html.indexOf('data-action="export-task"') < html.indexOf('data-action="cancel"'))
  assert.match(html, /data-action="cancel">撤旨/)
  assert.doesNotMatch(html, /<details|更多/)
  assert.doesNotMatch(html, /经验簿|核对执行|修订验收|扩容预算|重送交旨/)
  for (const status of ['delivered', 'canceled']) {
    scope.task.status = status
    assert.doesNotMatch(vm.runInContext('NPCRecommended.dossierActions(task, helpers)', scope), /dossier-more|撤旨|改定品级/)
  }
  scope.task.status = 'stopped'
  scope.NPCUI = undefined
  html = vm.runInContext('NPCRecommended.dossierActions(task, helpers)', scope)
  assert.doesNotMatch(html, /data-action="change-tier"/)
  scope.NPCUI = { context: 'harness' }
  for (const status of ['running', 'queued', 'stopped', 'delivered', 'canceled']) {
    scope.task = { id: 'one', status, rejected: 6, stop: { kind: 'quality' }, rejectionDecisionAvailable: false }
    assert.equal(vm.runInContext('NPCRecommended.decisionAction(task, helpers)', scope), '')
  }
  scope.task = { id: 'one', status: 'stopped', stop: { kind: 'breaker' }, rejectionDecisionAvailable: true }
  assert.match(vm.runInContext('NPCRecommended.decisionAction(task, helpers)', scope), /封驳裁定/)
  scope.task.rejectionDecisionAvailable = false
  assert.equal(vm.runInContext('NPCRecommended.decisionAction(task, helpers)', scope), '')
  scope.NPCUI = undefined
  assert.match(vm.runInContext('NPCRecommended.decisionAction(task, helpers)', scope), /data-action="resume">封驳裁定/)
})

class Element {
  children: Element[] = []
  parent?: Element
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  scrollTop = 0
  className: string
  constructor(name: string) { this.className = name }
  classList = { contains: (name: string) => this.className.split(' ').includes(name), add() {}, remove() {} }
  get firstElementChild() { return this.children[0] }
  get lastElementChild() { return this.children.at(-1)! }
  append(child: Element) { child.remove(); child.parent = this; this.children.push(child) }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this)
    this.parent = undefined
  }
  set innerHTML(value: string) {
    for (const child of [...this.children]) child.remove()
    if (value) {
      const overlay = new Element('overlay')
      overlay.append(new Element('overlay-shade'))
      this.append(overlay)
    }
  }
  insertAdjacentHTML(_position: string, html: string) {
    const panel = new Element(html)
    if (html === 'task-detail-panel') {
      panel.dataset.task = 't1'
      panel.append(new Element('drawer-body'))
    }
    this.append(panel)
  }
  querySelector(selector: string): Element | null {
    const [first, ...rest] = selector.split(' ')
    if (rest.length) return this.querySelector(first)?.querySelector(rest.join(' ')) ?? null
    const name = selector.slice(1)
    for (const child of this.children) {
      if (child.classList.contains(name)) return child
      const found = child.querySelector(selector)
      if (found) return found
    }
    return null
  }
  focus() {}
}

test('详情与节点导航复用同一外层和遮罩，返回恢复原奏卷及滚动，关闭全部释放背景', () => {
  const root = new Element('root')
  const background = { inert: false }
  const focus = { isConnected: true, calls: 0, focus() { this.calls++ } }
  const scope = vm.createContext({
    overlayEpoch: 0, taskDetailReturn: null, taskDetailTab: 'flow', taskDetailScroll: new Map(),
    state: { busy: false, modal: 'task-detail' }, returnFocus: null, window: {},
    document: { activeElement: focus, dispatchEvent() {}, body: { classList: { add() {}, remove() {} } },
      querySelector: (selector: string) => selector === '.app' ? background : null },
    $: (id: string) => id === 'overlay-root' ? root : id === 'view' ? new Element('view') : null,
    CustomEvent: class {}, requestAnimationFrame: (fn: () => void) => fn(),
    syncTabDirection() {}, courtWording() {}, prepareFields() {}, decorateProjects() {},
    taskById: () => ({}), restoreDisclosures() {}, rememberDisclosures() {}, render() {},
  })
  vm.runInContext(app.slice(app.indexOf('  function openOverlay('), app.indexOf('  // 朝议各层')), scope)
  vm.runInContext("openOverlay('task-detail-panel', 'detail')", scope)
  const overlay = root.firstElementChild
  const shade = overlay.firstElementChild
  const dossier = overlay.lastElementChild
  dossier.querySelector('.drawer-body')!.scrollTop = 184
  vm.runInContext("openOverlay('node-detail-panel', 'detail')", scope)
  assert.equal(root.firstElementChild, overlay)
  assert.equal(overlay.firstElementChild, shade)
  assert.equal(overlay.children.length, 2)
  assert.equal(overlay.lastElementChild.style.animation, 'none')
  assert.equal(background.inert, true)
  vm.runInContext('closeOverlay()', scope)
  assert.equal(root.firstElementChild, overlay)
  assert.equal(overlay.firstElementChild, shade)
  assert.equal(overlay.lastElementChild, dossier)
  assert.equal(dossier.querySelector('.drawer-body')!.scrollTop, 184)
  assert.equal(focus.calls, 1)
  vm.runInContext("openOverlay('node-detail-panel', 'detail'); closeOverlay(true)", scope)
  assert.equal(root.children.length, 0)
  assert.equal(background.inert, false)
})

test('起居注长正文折叠保留完整原文，短正文直接显示，内容均转义', () => {
  const scope = vm.createContext({
    esc: (value: unknown) => String(value ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    icon: () => '', button: () => '', NPCShared: {},
  })
  vm.runInContext(app.slice(app.indexOf('  function auditList('), app.indexOf('  function auditPage(')), scope)
  const text = '<script>' + '长原文'.repeat(500)
  scope.entries = [{ id: 'e1', detail: text, action: '诏令', at: 't', task: 'one' }]
  const html = vm.runInContext('auditList(entries)', scope)
  assert.match(html, /<details class="audit-original"/)
  assert.match(html, /tabindex="0" aria-label="起居原文，可滚动"/)
  assert.ok(html.includes(text.replace('<script>', '&lt;script&gt;')))
  assert.ok(!html.includes('<script>'))
  scope.entries = [{ detail: '简短记录' }]
  assert.doesNotMatch(vm.runInContext('auditList(entries)', scope), /<details/)
})

test('正式外观草稿不自动写入，保存失败后关闭恢复，成功保存后关闭保留', async () => {
  const source = readFileSync(new URL('../src/ui-runtime.ts', import.meta.url), 'utf8')
  const changes: ((event: unknown) => void)[] = []
  const writes: unknown[] = []
  let fail = true
  const scope = vm.createContext({
    appearance: { design: 'paper', layout: 'recommended', theme: 'light' },
    savedAppearance: undefined, appearanceSaving: false, data: { settings: {} }, notify() {},
    document: { body: { dataset: {} }, getElementById: () => null,
      addEventListener: (_name: string, fn: (event: unknown) => void) => changes.push(fn) },
    call: async (_action: string, value: unknown) => { writes.push(value); if (fail) throw new Error('保存拒绝') },
  })
  scope.window = scope
  scope.w = scope
  vm.runInContext(readFileSync(new URL('../docs/ui-prototype/presentation.js', import.meta.url), 'utf8'), scope)
  vm.runInContext(stripTypeScriptTypes(source.slice(source.indexOf('const designs:'), source.indexOf('function mergeSummaries('))), scope)
  const methods = source.slice(source.indexOf('  beginSettings()'), source.indexOf('  newForm('))
  vm.runInContext(stripTypeScriptTypes(`const api = { ${methods} }`), scope)
  const changeStart = source.indexOf("document.addEventListener('change', event =>")
  const changeEnd = source.indexOf("document.addEventListener('change', event =>", changeStart + 1)
  vm.runInContext(stripTypeScriptTypes(source.slice(changeStart, changeEnd)), scope)
  vm.runInContext('api.beginSettings()', scope)
  changes[0]({ target: { id: 'design-choice', value: 'inkstone' } })
  assert.equal(writes.length, 0)
  assert.equal(scope.document.body.dataset.design, 'inkstone')
  await assert.rejects(vm.runInContext('api.saveSettings()', scope), /保存拒绝/)
  vm.runInContext('api.cancelSettings()', scope)
  assert.equal(scope.document.body.dataset.design, 'paper')
  vm.runInContext('api.beginSettings()', scope)
  changes[0]({ target: { id: 'design-choice', value: 'celadon' } })
  fail = false
  await vm.runInContext('api.saveSettings()', scope)
  vm.runInContext('api.cancelSettings()', scope)
  assert.equal(scope.document.body.dataset.design, 'celadon')
  assert.equal(writes.length, 2)
})
