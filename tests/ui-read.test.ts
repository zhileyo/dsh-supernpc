import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

type Kind = 'court' | 'morning'
type Snapshot = Partial<Record<Kind, unknown>>
type Request = (action: string) => unknown
type Click = (event: { target: { closest(selector: string): unknown }; preventDefault(): void }) => unknown
type Scope = vm.Context & {
  NPCAPI?: { read?: () => Snapshot; court?: Request; morning?: Request }
  NPCCourt?: { page(): string }
  NPCMorning?: { page(): string; syncRoute(active: boolean): void }
}

const courtData = () => ({
  roster: [{ id: 'minister', name: '实录官', role: '中书省', duty: '议事', personality: '谨慎', color: '#900' }],
  defaults: [], positions: {}, topics: [{ title: '实际议题', prompt: '宿主返回的缘起' }],
  sessions: [], session: null,
})
const morningData = () => ({
  items: [{ title: '实际朝报', source: '真实源', cat: 'ai', link: 'https://example.com/news' }],
  cats: [{ id: 'ai', name: 'AI', emoji: '' }], sources: [], legacy: [],
  stats: { total: 1, byCat: { ai: 1 } }, status: 'ok', refreshMinutes: 120,
})
const validData = (kind: Kind) => kind === 'court' ? courtData() : morningData()
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function deferred() {
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function harness(kind: Kind, initial: Snapshot = {}) {
  let snapshot = initial
  let response: Request = () => Promise.reject(new Error('宿主拒绝读取 <无会话>'))
  const calls: string[] = []
  const clicks: Click[] = []
  let renders = 0
  let html = ''
  const scope = vm.createContext({
    Error, Date, queueMicrotask,
    clearTimeout() {},
    addEventListener() {},
    NPCShared: {
      esc: (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!),
      icon: (name: string) => `<svg aria-hidden="true" stroke="currentColor" data-icon="${name}"></svg>`,
      toast() {},
    },
    document: {
      addEventListener: (name: string, listener: Click) => { if (name === 'click') clicks.push(listener) },
      getElementById: () => null,
      querySelector: () => null,
    },
  }) as Scope
  scope.window = scope
  const page = () => {
    const ui = kind === 'court' ? scope.NPCCourt : scope.NPCMorning
    assert.ok(ui)
    if (kind === 'morning') scope.NPCMorning!.syncRoute(true)
    html = ui.page()
    return html
  }
  const render = () => {
    renders++
    // 原实现无限重绘时截断测试驱动，仍由请求次数断言证明缺陷。
    if (renders <= 8) page()
  }
  scope.NPCAppRender = render
  scope.NPCAPI = {
    read: () => snapshot,
    [kind]: (action: string) => {
      calls.push(action)
      return Promise.resolve(response(action)).then(result => {
        const value = (result as Snapshot | null)?.[kind]
        if (value) { snapshot = { ...snapshot, [kind]: value }; render() }
        return result
      })
    },
  }
  vm.runInContext(readFileSync(new URL(`../docs/ui-prototype/${kind}.js`, import.meta.url), 'utf8'), scope)
  const click = async (action: string, id = '') => {
    if (kind === 'morning' && ['retry', 'refresh'].includes(action)) {
      // 朝报重试改为离页再入；同页无重取或采集按钮。
      scope.NPCMorning!.syncRoute(false)
      scope.NPCMorning!.syncRoute(true)
      await tick()
      return
    }
    const target = { dataset: { [kind]: action, id } }
    await Promise.all(clicks.map(listener => listener({
      target: { closest: selector => selector === `[data-${kind}]` ? target : null },
      preventDefault() {},
    })))
    await tick()
  }
  return {
    scope, calls, page, click, html: () => html, renders: () => renders,
    respond: (next: Request) => { response = next },
    snapshot: (next: Snapshot) => { snapshot = next },
  }
}

for (const kind of ['court', 'morning'] as const) {
  const action = kind === 'court' ? 'view' : 'refresh'
  const failure = kind === 'court' ? /宿主拒绝读取 &lt;无会话&gt;/ : /尚未送达|打开会话/
  const missing = kind === 'court' ? /缺失/ : /尚未送达/
  const pending = kind === 'court' ? /data-court="retry"[^>]*disabled/ : /朝报正在呈送/
  test(`${kind} 首读拒绝后重绘停止，显式重试成功展示实际快照`, async () => {
    const h = harness(kind)
    h.page()
    await tick()
    for (let n = 0; n < 10; n++) h.page()
    await tick()
    assert.deepEqual(h.calls, [action])
    assert.match(h.html(), failure)
    if (kind === 'court') assert.match(h.html(), /data-court="retry"/)
    else assert.doesNotMatch(h.html(), /data-morning="(?:retry|refresh)"/)
    h.respond(() => ({ [kind]: validData(kind) }))
    await h.click('retry')
    assert.deepEqual(h.calls, [action, action])
    assert.match(h.page(), kind === 'court' ? /实际议题/ : /实际朝报/)
    assert.doesNotMatch(h.html(), /宿主拒绝读取/)
    for (let n = 0; n < 10; n++) h.page()
    assert.equal(h.calls.length, 2)
    assert.ok(h.renders() < 8)
  })

  for (const [label, result] of [
    ['null', null],
    ['缺响应字段', {}],
    ['缺数据', { [kind]: null }],
    ['缺名册或缓存条目', { [kind]: {} }],
    ['名册或缓存条目类型错误', { [kind]: kind === 'court' ? { roster: {} } : { items: {} } }],
  ] as const) {
    test(`${kind} ${label} 是缺失错误，不因重绘重读`, async () => {
      const h = harness(kind)
      h.respond(() => result)
      h.page()
      await tick()
      for (let n = 0; n < 10; n++) h.page()
      await tick()
      assert.deepEqual(h.calls, [action])
      assert.match(h.html(), missing)
      if (kind === 'court') assert.match(h.html(), /data-court="retry"/)
      else assert.doesNotMatch(h.html(), /data-morning="(?:retry|refresh)"/)
      h.respond(() => ({ [kind]: validData(kind) }))
      await h.click('retry')
      assert.equal(h.calls.length, 2)
      assert.match(h.page(), kind === 'court' ? /实际议题/ : /实际朝报/)
    })
  }

  test(`${kind} 读取中多次重绘与点击重试均并发去重`, async () => {
    const h = harness(kind)
    const first = deferred()
    h.respond(() => first.promise)
    h.page()
    for (let n = 0; n < 10; n++) h.page()
    const pendingClick = h.click('retry')
    await tick()
    assert.deepEqual(h.calls, [action])
    first.reject(new Error('读取暂止'))
    await pendingClick
    await tick()
    const retry = deferred()
    h.respond(() => retry.promise)
    // 朝议 click 会等待读取，朝报 click 不等待；保留进行中的事件。
    const clicks = [h.click('retry'), h.click('retry'), h.click('retry')]
    await tick()
    assert.deepEqual(h.calls, [action, action])
    assert.match(h.page(), pending)
    retry.resolve({ [kind]: validData(kind) })
    await Promise.all(clicks)
    assert.match(h.page(), kind === 'court' ? /实际议题/ : /实际朝报/)
  })

  for (const capability of ['api', 'read', kind] as const) {
    test(`${kind} 缺少 ${capability} 能力时明确报错且停止`, async () => {
      const h = harness(kind)
      if (capability === 'api') delete h.scope.NPCAPI
      else delete h.scope.NPCAPI![capability]
      assert.doesNotThrow(() => h.page())
      await tick()
      for (let n = 0; n < 10; n++) h.page()
      assert.match(h.html(), kind === 'court' ? /宿主.*能力.*(?:未就绪|不可用)/ : /确认插件已加载/)
      if (kind === 'court') assert.match(h.html(), /data-court="retry"/)
      else assert.doesNotMatch(h.html(), /<button/)
      assert.deepEqual(h.calls, [])
      await h.click('retry')
      assert.deepEqual(h.calls, [])
    })
  }

  test(`${kind} 同步异常也保持失败停止态`, async () => {
    const h = harness(kind)
    h.respond(() => { throw new Error('同步读取失败') })
    assert.doesNotThrow(() => h.page())
    await tick()
    for (let n = 0; n < 10; n++) h.page()
    assert.deepEqual(h.calls, [action])
    assert.match(h.html(), kind === 'court' ? /同步读取失败/ : /尚未送达/)
  })

  test(`${kind} 响应有效但 read 快照未更新时不报成功`, async () => {
    const h = harness(kind)
    h.scope.NPCAPI![kind] = () => {
      h.calls.push(action)
      return Promise.resolve({ [kind]: validData(kind) })
    }
    h.page()
    await tick()
    for (let n = 0; n < 10; n++) h.page()
    assert.deepEqual(h.calls, [action])
    assert.match(h.html(), missing)
  })

  test(`${kind} 失败的显式重试仍停止，后续重绘不启动第三次请求`, async () => {
    const h = harness(kind)
    h.page()
    await tick()
    await h.click('retry')
    for (let n = 0; n < 10; n++) h.page()
    await tick()
    assert.deepEqual(h.calls, [action, action])
    assert.match(h.html(), kind === 'court' ? /宿主拒绝读取/ : failure)
  })

  test(`${kind} read 抛错不能解除进行中请求的并发护栏`, async () => {
    const h = harness(kind)
    const request = deferred()
    const read = h.scope.NPCAPI!.read!
    h.scope.NPCAPI!.read = () => { throw new Error('快照读取失败') }
    h.respond(() => request.promise)
    h.page()
    const clicks = [h.click('retry'), h.click('retry')]
    await tick()
    assert.deepEqual(h.calls, [action])
    request.resolve({ [kind]: validData(kind) })
    await Promise.all(clicks)
    await tick()
    for (let n = 0; n < 10; n++) h.page()
    assert.deepEqual(h.calls, [action])
    assert.match(h.html(), kind === 'court' ? /快照读取失败/ : /尚未送达/)
    h.scope.NPCAPI!.read = read
    h.respond(() => ({ [kind]: validData(kind) }))
    await h.click('retry')
    assert.deepEqual(h.calls, [action, action])
    assert.match(h.page(), kind === 'court' ? /实际议题/ : /实际朝报/)
  })

  test(`${kind} 已有有效快照无需补读，后续 read 更新如实展示`, () => {
    const h = harness(kind, { [kind]: validData(kind) })
    assert.match(h.page(), kind === 'court' ? /实际议题/ : /实际朝报/)
    const changed = kind === 'court'
      ? { ...courtData(), topics: [{ title: '新议题', prompt: '' }] }
      : { ...morningData(), items: [{ title: '新朝报' }] }
    h.snapshot({ [kind]: changed })
    assert.match(h.page(), kind === 'court' ? /新议题/ : /新朝报/)
    assert.deepEqual(h.calls, [])
  })
}

test('缺缓存朝报进入菜单采集，在途再次进入互斥且成功显示实际数据', async () => {
  const h = harness('morning')
  h.page()
  await tick()
  assert.doesNotMatch(h.page(), /data-morning="(?:refresh|retry)"/)
  const refresh = deferred()
  h.respond(() => refresh.promise)
  const clicks = [h.click('refresh'), h.click('refresh'), h.click('retry')]
  await tick()
  assert.deepEqual(h.calls, ['refresh', 'refresh'])
  assert.match(h.page(), /朝报正在呈送/)
  refresh.resolve({ morning: morningData() })
  await Promise.all(clicks)
  assert.match(h.page(), /实际朝报/)
  assert.match(h.html(), /呈御前一览/)
  assert.doesNotMatch(h.html(), /data-morning="(?:refresh|retry)"/)
})

test('朝报采集缺失缓存不能作为采集成功，重绘不再自动读取', async () => {
  const h = harness('morning')
  h.page()
  await tick()
  h.respond(() => ({ morning: null }))
  await h.click('refresh')
  for (let n = 0; n < 10; n++) h.page()
  assert.deepEqual(h.calls, ['refresh', 'refresh'])
  assert.match(h.html(), /尚未送达/)
})

test('朝报采集失败保留旧报，重新进入成功清除旧错误', async () => {
  const h = harness('morning', { morning: morningData() })
  h.page()
  await h.click('refresh')
  assert.match(h.page(), /暂呈旧报/)
  h.snapshot({})
  h.respond(() => ({ morning: morningData() }))
  await h.click('retry')
  assert.match(h.page(), /实际朝报/)
  assert.doesNotMatch(h.html(), /宿主拒绝读取/)
})
