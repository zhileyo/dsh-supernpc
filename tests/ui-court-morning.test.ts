import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

type Kind = 'court' | 'morning'
type Element = {
  dataset: Record<string, string>
  value: string
  textContent: string
  disabled: boolean
  attrs: Record<string, string>
  focus(): void
  setAttribute(key: string, value: string): void
  removeAttribute(key: string): void
}
type KeyEvent = { key?: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number; repeat?: boolean }
type Listener = (event: KeyEvent & { target: { closest(selector: string): Element | null }; preventDefault(): void }) => unknown
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const courtData = (phase?: string) => ({
  roster: ['a', 'b'].map((id, index) => ({
    id, name: index ? '魏征' : '房玄龄', role: '中书省', duty: '议事', personality: '谨慎',
    color: '#900', emoji: '👻',
  })),
  defaults: ['a', 'b'], positions: {}, topics: [{ title: '成题', prompt: '缘起' }], sessions: [],
  session: phase ? {
    id: 'one', phase, officials: ['a', 'b'], topic: { title: '议题', prompt: '' },
    round: 1, maxRounds: 2, createdAt: '2026-11-23T00:00:00Z',
    statements: [{ name: '魏征', emoji: '👻', text: '奏对', round: 1, role: '门下省', mode: 'sim' }],
    emperorNotes: [{ text: '上谕', at: '2026-11-23T00:00:00Z' }],
  } : null,
})
const morningData = (generatedAt = '2026-11-23T00:00:00Z') => ({
  generatedAt, stale: false, empty: false, refreshMinutes: 120, status: 'ok',
  cats: [{ id: 'ai', name: 'AI', emoji: '🤖' }],
  items: [{ cat: 'ai', title: '朝报正文', source: '公开源', link: 'https://example.com', fetchedAt: generatedAt }],
  sources: [], stats: { total: 1, byCat: { ai: 1 } },
})

function harness(kind: Kind, data: unknown = kind === 'court' ? courtData() : morningData()) {
  let now = Date.parse('2026-11-23T01:59:59Z')
  let snapshot: Record<string, unknown> = {
    [kind]: data, courtContext: { sessionId: 'session-1', projectName: '<项目>', cwd: '/repo&scope' },
  }
  const listeners: Record<string, Listener[]> = {}
  const elements = new Map<string, Element>()
  const timers = new Map<number, { fn: () => void; at: number }>()
  const calls: { action: string; payload: unknown }[] = []
  const toasts: { text: string; error?: boolean }[] = []
  let response: (action: string) => unknown = () => ({ [kind]: data })
  let focused = ''
  let html = ''
  let renderCount = 0
  let nextTimer = 0
  const doc = {
    hidden: false, visibilityState: 'visible',
    addEventListener(name: string, fn: Listener) { (listeners[name] ||= []).push(fn) },
    getElementById(id: string) { return elements.get(id) || null },
    querySelector(selector: string) {
      if (selector === '.morning-page') return kind === 'morning' ? {} : null
      const key = /\[data-court-input="([^"]+)"\]/.exec(selector)?.[1]
      return key ? elements.get(`court-${key}`) || null : null
    },
    querySelectorAll(selector: string) { return selector === '[data-morning-age]' ? [...elements.values()].filter(el => el.dataset.morningAge != null) : [] },
  }
  class FakeDate extends Date { static now() { return now } }
  const scope = vm.createContext({
    Error, Date: FakeDate, queueMicrotask, document: doc, location: { hash: `#${kind}` },
    setTimeout(fn: () => void, ms: number) { timers.set(++nextTimer, { fn, at: now + ms }); return nextTimer },
    clearTimeout(id: number) { timers.delete(id) },
    addEventListener(name: string, fn: Listener) { (listeners[name] ||= []).push(fn) },
    NPCShared: {
      esc: (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!),
      icon: (name: string) => `<svg aria-hidden="true" stroke="currentColor" data-shared-icon="${name}"></svg>`,
      toast(text: string, options: { error?: boolean } = {}) { toasts.push({ text, ...options }) },
    },
  })
  scope.window = scope
  const page = () => {
    renderCount++
    html = scope[kind === 'court' ? 'NPCCourt' : 'NPCMorning'].page()
    return html
  }
  scope.NPCAppRender = page
  scope.NPCAPI = {
    read: () => snapshot,
    [kind]: async (action: string, payload: unknown) => { calls.push({ action, payload }); return response(action) },
    copyText: async () => { throw new Error('剪贴板拒绝') },
  }
  vm.runInContext(readFileSync(new URL(`../docs/ui-prototype/${kind}.js`, import.meta.url), 'utf8'), scope)
  function element(id: string, dataset: Record<string, string> = {}) {
    const el: Element = {
      dataset, value: '', textContent: '', disabled: false, attrs: {},
      focus() { focused = id },
      setAttribute(key, value) { this.attrs[key] = value },
      removeAttribute(key) { delete this.attrs[key] },
    }
    elements.set(id, el)
    return el
  }
  const emit = async (name: string, target?: Element, keys: KeyEvent = {}) => {
    await Promise.all((listeners[name] || []).map(fn => fn({
      ...keys, target: { closest: selector => target && (!selector.includes('splitter')) ? target : null }, preventDefault() {},
    })))
    await tick()
  }
  return {
    scope, page, calls, toasts, elements, timers, doc, element,
    html: () => html, focused: () => focused, renders: () => renderCount,
    snapshot(value: Record<string, unknown>) { snapshot = value },
    respond(fn: typeof response) { response = fn },
    enter() { scope.NPCMorning.syncRoute(false); scope.NPCMorning.syncRoute(true); return tick() },
    settings() { return scope.NPCMorning.sourceSettings() as string },
    click(action: string, extra: Record<string, string> = {}) { return emit('click', element('action', { [kind]: action, ...extra })) },
    async input(key: string, value: string) {
      const el = elements.get(`court-${key}`) || element(`court-${key}`, { courtInput: key })
      el.value = value
      await emit('input', el)
      return el
    },
    emit,
    advance(ms: number) {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.fn() }
      }
    },
  }
}

test('中断朝议保留查阅并可进入新议题表单，运行中不能另开', async () => {
  const court = courtData('running')
  ;(court.session as any).execution = { status: 'interrupted', callId: 'old', automatic: false }
  const h = harness('court', court)
  assert.match(h.page(), /data-court="new"/)
  assert.doesNotMatch(h.page(), /data-court="say"/)
  await h.click('new')
  assert.match(h.page(), /data-court="start"/)
  assert.doesNotMatch(h.page(), /data-court="advance"/)
  assert.equal(court.session?.statements.length, 1)
  const live = harness('court', courtData('running'))
  await live.click('new')
  assert.doesNotMatch(live.page(), /data-court="start"/)
})

test('朝议空议题标记字段、关联说明并聚焦，只统计当前字数', async () => {
  const h = harness('court')
  h.element('court-title', { courtInput: 'title' })
  h.page()
  await h.click('start')
  assert.equal(h.calls.length, 0)
  assert.equal(h.focused(), 'court-title')
  assert.match(h.page(), /id="court-title"[^>]*aria-invalid="true"[^>]*aria-describedby="court-title-count court-title-error"/)
  assert.match(h.html(), /id="court-title-count"[^>]*>0 字/)
  assert.match(h.html(), /id="court-prompt-count"[^>]*>0 字/)
  assert.doesNotMatch(h.html(), /maxlength=/)
  h.element('court-title-count')
  h.element('court-title-error')
  const renders = h.renders()
  const field = await h.input('title', '议题')
  assert.equal(h.renders(), renders)
  assert.notEqual(field.attrs['aria-invalid'], 'true')
  assert.equal(h.elements.get('court-title-count')!.textContent, '2 字')
})

test('服务错误持久保留议题和缘起草稿，使用共享错误通知', async () => {
  const h = harness('court')
  h.page()
  await h.input('title', '<议题>')
  await h.input('prompt', '尚未提交的缘起')
  h.respond(() => { throw new Error('宿主拒绝 <无权限>') })
  await h.click('start')
  assert.match(h.page(), /宿主拒绝 &lt;无权限&gt;/)
  assert.match(h.html(), /role="alert"/)
  assert.match(h.html(), /value="&lt;议题&gt;"/)
  assert.match(h.html(), /尚未提交的缘起/)
  assert.deepEqual(h.toasts, [{ text: '宿主拒绝 <无权限>', error: true }])
})

test('上谕只统计当前字数，空白不呈交，失败保留草稿', async () => {
  const h = harness('court', courtData('running'))
  h.element('court-note', { courtInput: 'note' })
  h.page()
  assert.match(h.html(), /id="court-note-count"[^>]*>0 字/)
  await h.click('say')
  assert.equal(h.calls.length, 0)
  await h.input('note', '保留上谕')
  h.respond(() => { throw new Error('奏请失败') })
  await h.click('say')
  assert.match(h.page(), /保留上谕/)
  assert.match(h.html(), /奏请失败/)
})

test('Enter 呈交上谕，Shift+Enter、输入法组合与长按不呈交，失败保留草稿', async () => {
  const h = harness('court', courtData('running'))
  const field = await h.input('note', '先核预算')
  assert.doesNotMatch(h.page(), /data-court="say"/)
  for (const keys of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await h.emit('keydown', field, { key: 'Enter', ...keys })
  }
  assert.equal(h.calls.length, 0)
  h.respond(() => { throw new Error('奏请失败') })
  await h.emit('keydown', field, { key: 'Enter' })
  assert.match(h.page(), /先核预算/)
  h.respond(() => ({ accepted: true }))
  await h.emit('keydown', field, { key: 'Enter' })
  assert.equal(h.calls.length, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[1])), { action: 'say', payload: { text: '先核预算', sessionId: 'one' } })
  assert.match(h.page(), /id="court-note"[^>]*><\/textarea>/)
})

test('上谕在途不重发，发送期间新草稿不被清除；中断与散朝场次不呈交', async () => {
  const h = harness('court', courtData('running'))
  let finish!: (value: unknown) => void
  h.respond(() => new Promise(resolve => { finish = resolve }))
  const field = await h.input('note', '原上谕')
  const sending = h.emit('keydown', field, { key: 'Enter' })
  await tick()
  await h.emit('keydown', field, { key: 'Enter' })
  await h.input('note', '新草稿')
  assert.equal(h.calls.length, 1)
  finish({ accepted: true })
  await sending
  assert.match(h.page(), /新草稿/)
  for (const phase of ['interrupted', 'concluded']) {
    const data = courtData(phase === 'concluded' ? phase : 'running')
    if (phase === 'interrupted') Object.assign(data.session!, { execution: { status: phase } })
    h.snapshot({ court: data })
    await h.emit('keydown', field, { key: 'Enter' })
  }
  assert.equal(h.calls.length, 1)
})

for (const [key, previousLimit] of [['title', 60], ['prompt', 1200], ['note', 1000]] as const) {
  test(`${key} 超过旧上限的草稿完整提交`, async () => {
    const h = harness('court', courtData(key === 'note' ? 'running' : undefined))
    h.page()
    await h.input('title', '议题')
    const text = '字'.repeat(previousLimit + 1)
    await h.input(key, text)
    await h.click(key === 'note' ? 'say' : 'start')
    assert.equal(h.calls.length, 1)
    const payload = h.calls[0]!.payload as Record<string, unknown>
    assert.equal(payload[key === 'note' ? 'text' : key], text)
  })
}

for (const phase of ['running', 'ready', 'concluded']) {
  test(`朝议 ${phase} 名单只读禁选且有可见说明`, async () => {
    const h = harness('court', courtData(phase))
    assert.match(h.page(), /data-court="toggle"[\s\S]*?disabled/)
    assert.match(h.html(), /名单已锁定/)
    await h.click('toggle', { id: 'a' })
    if (phase === 'concluded') await h.click('new')
    assert.match(h.page(), /aria-pressed="true"/)
    assert.equal(h.calls.length, 0)
  })
}

for (const kind of ['court', 'morning'] as const) {
  test(`${kind} 会话范围只读，朝议收进须知，不改变权限`, () => {
    const h = harness(kind)
    if (kind === 'court') {
      assert.doesNotMatch(h.page(), /作用范围/)
      const source = readFileSync(new URL('../docs/ui-prototype/court.js', import.meta.url), 'utf8')
      h.scope.esc = (h.scope.NPCShared as { esc: unknown }).esc
      vm.runInContext(source.slice(source.indexOf('  function scopeText()'), source.indexOf('  function guidance()')), h.scope)
      h.scope.context = () => ({ sessionId: 'session-1', projectName: '<项目>', cwd: '/repo&scope' })
      const text = vm.runInContext('scopeText()', h.scope)
      assert.match(text, /session-1.*&lt;项目&gt;|&lt;项目&gt;.*session-1/)
      assert.match(text, /\/repo&amp;scope/)
      assert.equal(h.calls.length, 0)
      return
    }
    assert.match(h.page(), /session-1/)
    assert.match(h.html(), /&lt;项目&gt;/)
    assert.match(h.html(), /\/repo&amp;scope/)
    assert.match(h.html(), /只读/)
    assert.equal(h.calls.length, 0)
  })
  test(`${kind} 无会话和缺能力的引导不同，恢复缓存无需重复读取`, async () => {
    const h = harness(kind, null)
    h.respond(() => { throw new Error('没有可用的根会话') })
    h.page()
    if (kind === 'morning') await h.enter()
    await tick()
    assert.match(h.page(), /在宿主.*打开.*会话/)
    h.snapshot({ courtContext: { sessionId: '', projectName: '', cwd: '' } })
    delete h.scope.NPCAPI[kind]
    await h.click('retry')
    assert.match(h.page(), /确认.*插件.*加载/)
    h.snapshot({ [kind]: kind === 'court' ? courtData() : morningData() })
    assert.match(h.page(), kind === 'court' ? /成题/ : /朝报正文/)
    for (let i = 0; i < 5; i++) h.page()
    assert.equal(h.calls.length, 1)
  })
}

test('朝报新闻年龄随时钟更新，绝不重绘和采集，陈旧仅见设置', () => {
  const h = harness('morning')
  assert.doesNotMatch(h.page(), /已陈旧/)
  const display = h.element('news-age', { morningAge: '2026-11-23T01:10:00Z' })
  const renders = h.renders()
  assert.equal(h.timers.size, 1)
  h.advance(60000)
  assert.match(display.textContent, /51 分钟前/)
  assert.match(h.settings(), /已陈旧/)
  assert.equal(h.renders(), renders)
  assert.equal(h.calls.length, 0)
  assert.equal(h.timers.size, 1)
})

test('朝报隐藏和离页停止显示时钟，恢复只更新本地显示', async () => {
  const h = harness('morning')
  h.page()
  const display = h.element('news-age', { morningAge: '2026-11-23T01:10:00Z' })
  h.doc.hidden = true
  h.doc.visibilityState = 'hidden'
  await h.emit('visibilitychange')
  assert.equal(h.timers.size, 0)
  h.advance(3600000)
  assert.equal(display.textContent, '')
  h.doc.hidden = false
  h.doc.visibilityState = 'visible'
  await h.emit('visibilitychange')
  assert.match(display.textContent, /小时前/)
  h.scope.location.hash = '#court'
  await h.emit('hashchange')
  assert.equal(h.timers.size, 0)
  assert.equal(h.calls.length, 0)
})

test('朝报新闻日期无效/未来不误报，空报无按钮，采集失败保留旧报', async () => {
  const h = harness('morning', morningData('invalid'))
  assert.doesNotMatch(h.page(), /NaN|Invalid Date|已陈旧/)
  const display = h.element('news-age', { morningAge: 'invalid' })
  h.advance(60000)
  assert.equal(display.textContent, '')
  h.snapshot({ morning: morningData('2026-11-24T00:00:00Z') })
  assert.doesNotMatch(h.page(), /已陈旧|（-\d/)
  h.snapshot({ morning: { ...morningData(), empty: true, items: [] } })
  h.advance(3600000)
  assert.match(h.page(), /尚未送达/)
  assert.doesNotMatch(h.html(), /data-morning="refresh"/)
  h.snapshot({ morning: morningData() })
  h.respond(() => { throw new Error('源站超时') })
  await h.enter()
  assert.match(h.page(), /暂呈旧报/)
  assert.match(h.html(), /朝报正文/)
  assert.doesNotMatch(h.html(), /源站超时|最近成功采集/)
  assert.equal(h.toasts.length, 0)
})

test('朝议复制失败持久显示错误并使用共享通知', async () => {
  const h = harness('court', courtData('concluded'))
  h.respond(() => ({ markdown: '纪要' }))
  await h.click('markdown')
  assert.match(h.page(), /复制失败/)
  assert.equal(h.toasts.at(-1)?.error, true)
})

test('朝议自动只派发一次后台命令，重读仍显示停步，取消确认前禁止续议', async () => {
  const court = courtData('running')
  const session = court.session as any
  const h = harness('court', court)
  h.respond(action => {
    if (action === 'auto') session.execution = { status: 'running', automatic: true }
    if (action === 'cancel') session.execution = { status: 'cancelling', automatic: false }
    return { court }
  })
  h.page()
  await h.click('auto')
  assert.deepEqual(h.calls.map(call => call.action), ['auto'])
  assert.match(h.html(), /data-court="auto"[^>]*>[\s\S]*?停步<\/button>/)
  assert.match(h.html(), /宿主后台自动议事中，离开本页仍继续/)
  h.page()
  assert.equal(h.calls.length, 1)
  await h.click('auto')
  assert.match(h.html(), /正在取消在途调用/)
  assert.match(h.html(), /data-court="auto"[^>]*disabled[^>]*>[\s\S]*?待取消确认<\/button>/)
  assert.match(h.html(), /data-court="conclude"[^>]*disabled/)
  await h.click('auto')
  await h.click('conclude')
  assert.deepEqual(h.calls.map(call => call.action), ['auto', 'cancel'])
  assert.equal((h.calls[1].payload as any).sessionId, 'one')
  session.execution = { status: 'idle', automatic: false }
  h.page()
  assert.doesNotMatch(h.html(), /data-court="auto"[^>]*disabled|data-court="conclude"[^>]*disabled/)
  await h.click('conclude')
  assert.deepEqual(h.calls.map(call => call.action), ['auto', 'cancel', 'conclude'])
})

test('手动奏对在等待响应时也可取消，宿主中断时禁用续议和散朝', async () => {
  const court = courtData('running')
  const h = harness('court', court)
  let fail!: (error: Error) => void
  h.respond(action => {
    if (action === 'advance') return new Promise((_, reject) => { fail = reject })
    if (action === 'cancel') (court.session as any).execution = { status: 'cancelling', automatic: false }
    return { court }
  })
  h.page()
  const manual = h.click('advance')
  await tick()
  assert.match(h.page(), /data-court="auto"[^>]*>[\s\S]*?停步/)
  await h.click('auto')
  fail(new Error('本步奏对已取消'))
  await manual
  assert.deepEqual(h.calls.map(call => call.action), ['advance', 'cancel'])
  assert.match(h.page(), /待取消确认/)
  ;(court.session as any).execution = { status: 'interrupted', automatic: false }
  assert.match(h.page(), /原调用结束未确认/)
  assert.match(h.html(), /data-court="auto"[^>]*disabled/)
  assert.match(h.html(), /data-court="conclude"[^>]*disabled/)
  await h.click('auto')
  await h.click('conclude')
  assert.equal(h.calls.length, 2)
})

for (const kind of ['court', 'morning'] as const) {
  test(`${kind} 缓存保留但宿主操作能力缺失时按钮禁用且说明可读，恢复不请求`, () => {
    const h = harness(kind)
    const request = h.scope.NPCAPI[kind]
    delete h.scope.NPCAPI[kind]
    h.page()
    if (kind === 'court') {
      assert.match(h.html(), /操作能力未就绪/)
      assert.match(h.html(), /data-court="start"[^>]*disabled/)
    } else assert.doesNotMatch(h.html(), /data-morning="(?:refresh|retry)"/)
    assert.match(h.html(), kind === 'court' ? /成题/ : /朝报正文/)
    h.scope.NPCAPI[kind] = request
    assert.doesNotMatch(h.page(), /操作能力未就绪/)
    assert.equal(h.calls.length, 0)
  })
}

test('首次采集失败显示未送达，旧报仍可读，时间记录移至设置', async () => {
  const h = harness('morning', { ...morningData(), status: 'failed', items: [], note: null })
  assert.match(h.page(), /尚未送达/)
  assert.doesNotMatch(h.html(), /最近成功采集：/)
  const failed = {
    ...morningData(), status: 'failed', lastAttemptAt: '2026-11-23T01:50:00Z',
    note: '本次采集失败，显示上次成功朝报；源健康为本次尝试结果',
  }
  h.snapshot({ morning: failed })
  h.respond(() => ({ morning: failed }))
  await h.enter()
  assert.match(h.page(), /暂呈旧报/)
  assert.doesNotMatch(h.html(), /最近成功采集|本次尝试|本次采集全部失败/)
  assert.match(h.settings(), /最近留报：2026-11-23T00:00:00Z/)
  assert.match(h.html(), /朝报正文/)
  assert.equal(h.toasts.length, 0)
})

test('设置中的陈旧标记遵守严格两小时阈值，御览无记录且保留筛选', async () => {
  const h = harness('morning')
  await h.click('filter', { id: 'ai' })
  h.advance(1000)
  assert.doesNotMatch(h.page(), /已陈旧/)
  assert.doesNotMatch(h.settings(), /已陈旧/)
  const renders = h.renders()
  h.advance(1)
  assert.match(h.settings(), /已陈旧/)
  assert.equal(h.renders(), renders)
  assert.match(h.html(), /data-id="ai" aria-pressed="true"/)
  assert.equal(h.calls.length, 0)
})
