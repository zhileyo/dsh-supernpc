import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { uiDocument } from './ui-document.ts'
import { uiHarness } from './ui-test-harness.ts'

test('起居注长编号不挤掉归属与摘要，查阅和检索保留完整身份', async () => {
  const h = await uiHarness()
  const id = '0f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f'
  try {
    await h.page.evaluate(id => {
      const w = window as any
      const t = structuredClone(w.fixture.tasks.find((t: any) => t.id === 'TASK-024'))
      t.id = id; t.projectId = 'p1'; t.projectName = '文档交付项目'; t.title = '补齐自动交付的说明与验收'
      t.audit = [{ id: 'p2-audit', task: id, action: '查阅', actor: '刑部', detail: '核对成果与原旨',
        timestamp: '2026-11-25T00:00:00Z', at: '2026-11-25T00:00:00Z' }]
      w.fixture.tasks = [t]
    }, id)
    await h.refresh()
    await h.frame.locator('.rec-brief').waitFor()
    await h.route('audit', '.audit-task-context')
    const link = h.frame.locator('.audit-task-link')
    assert.equal(await link.textContent(), '0f1e2d3c…3e4f')
    assert.equal(await link.getAttribute('data-id'), id)
    assert.equal(await link.getAttribute('aria-label'), `查阅旨意 ${id}`)
    for (const design of ['paper', 'celadon', 'inkstone']) {
      await h.frame.evaluate(design => { document.body.dataset.design = design }, design)
      for (const width of [320, 390, 650, 900, 1440]) {
        await h.page.setViewportSize({ width, height: 844 })
        const bounds = await h.frame.locator('.audit-task-context').evaluate(el => {
          const project = el.querySelector('.project-label')!.getBoundingClientRect()
          const summary = el.querySelector('.audit-task-summary')!.getBoundingClientRect()
          return { project: project.width, summary: summary.width, below: summary.top >= project.bottom,
            client: el.clientWidth, scroll: el.scrollWidth }
        })
        assert.ok(bounds.project >= 70 && bounds.summary > 70, JSON.stringify({ width, design, bounds }))
        assert.ok(bounds.scroll <= bounds.client + 1)
        if (width <= 650) assert.ok(bounds.below)
      }
    }
    await h.frame.locator('#audit-query').fill(id)
    await h.frame.waitForFunction(() => document.querySelectorAll('.audit-item').length === 1)
    assert.equal(await link.getAttribute('data-id'), id)
    await link.click()
    await h.frame.locator('.task-detail-panel').waitFor()
    assert.equal(await h.frame.locator('.task-detail-panel').getAttribute('data-task'), id)
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

test('长项目概览不横溢，单列选旨定位与返回在异步重绘后稳定', async () => {
  const h = await uiHarness()
  const { frame, page } = h
  const settled = async () => {
    await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await frame.locator('.rec-brief-actions [data-action="task-detail"]').waitFor()
    await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
  const position = () => frame.evaluate(() => {
    const view = document.querySelector('#view')!
    const summary = document.querySelector('#board-summary')!.getBoundingClientRect()
    const detail = document.querySelector('.rec-brief-actions [data-action="task-detail"]')!.getBoundingClientRect()
    const bounds = view.getBoundingClientRect()
    return { width: view.clientWidth, scrollWidth: view.scrollWidth, left: view.scrollLeft, top: view.scrollTop,
      summaryTop: summary.top, detailLeft: detail.left, detailRight: detail.right,
      viewTop: bounds.top, viewBottom: bounds.bottom, viewLeft: bounds.left, viewRight: bounds.right,
      focus: document.activeElement?.id }
  })
  try {
    await page.evaluate(() => {
      const w = window as any
      const base = w.fixture.tasks.find((t: any) => t.id === 'TASK-024')
      w.fixture.tasks = Array.from({ length: 8 }, (_, i) => ({
        ...structuredClone(base), id: `P1-${i}`, title: `第${i + 1}道旨意`, projectId: 'p1',
        projectName: '跨平台开发与验收项目'.repeat(8), revision: 20,
      }))
      w.delays.detail = 200
    })
    await h.refresh()
    for (const [width, height] of [[375, 844], [390, 844], [768, 844], [769, 844], [1440, 960], [1024, 600]]) {
      await page.setViewportSize({ width, height })
      await frame.locator('[data-action="board-focus"]').nth(1).click()
      await settled()
      const p = await position()
      assert.ok(p.scrollWidth <= p.width + 1, JSON.stringify(p))
      assert.equal(p.left, 0)
      assert.equal(p.focus, 'board-summary')
      assert.ok(p.detailLeft >= p.viewLeft && p.detailRight <= p.viewRight, JSON.stringify(p))
      const stacked = width <= 768 || height <= 640
      assert.equal(await frame.locator('[data-action="board-list"]').isVisible(), stacked)
      if (stacked) assert.ok(p.summaryTop >= p.viewTop && p.summaryTop < p.viewTop + 100, JSON.stringify(p))
      else assert.equal(p.top, 0)
      await frame.locator('.rec-brief-actions [data-action="task-detail"]').click()
      await frame.locator('.task-detail-panel').waitFor()
      assert.equal(await frame.locator('#view').evaluate(el => el.scrollLeft), 0)
      await page.keyboard.press('Escape')
      await frame.locator('.task-detail-panel').waitFor({ state: 'hidden' })
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await frame.locator('[data-action="board-focus"]').nth(5).scrollIntoViewIfNeeded()
    const returnTop = await frame.locator('#view').evaluate(el => el.scrollTop)
    await frame.locator('[data-action="board-focus"]').nth(5).click()
    await settled()
    const before = await position()
    await h.refresh()
    await settled()
    assert.equal((await position()).top, before.top)
    assert.equal((await position()).focus, 'board-summary')
    await frame.locator('[data-action="board-list"]').click()
    await settled()
    assert.equal(await frame.locator('#view').evaluate(el => el.scrollTop), returnTop)
    assert.equal(await frame.evaluate(() => (document.activeElement as HTMLElement)?.dataset.id), 'P1-5')
    const row = frame.locator('[data-action="board-focus"]').nth(2)
    await row.scrollIntoViewIfNeeded()
    await row.hover()
    await page.mouse.down()
    await h.refresh()
    await page.mouse.up()
    await settled()
    assert.equal(await frame.locator('#board-summary h2').textContent(), '第3道旨意')
    assert.equal((await position()).focus, 'board-summary')
    await frame.locator('[data-action="board-list"]').click()
    await settled()
    await frame.locator('[data-action="board-focus"]').nth(3).focus()
    await page.keyboard.press('Enter')
    await settled()
    assert.equal(await frame.locator('#board-summary h2').textContent(), '第4道旨意')
    assert.equal((await position()).focus, 'board-summary')
    // 迟到正文期间用户返回列表阅读，不再自动滚动或抢回概览焦点。
    await page.evaluate(() => { (window as any).delays.detail = 800 })
    await frame.locator('[data-action="board-list"]').click()
    await settled()
    await frame.locator('[data-action="board-focus"]').nth(6).click()
    await frame.locator('.rec-pending').waitFor()
    await frame.locator('#view').evaluate(el => { el.scrollTop = 100 })
    await frame.locator('#task-search').focus()
    const readingTop = await frame.locator('#view').evaluate(el => el.scrollTop)
    await settled()
    assert.equal((await position()).top, readingTop)
    assert.equal((await position()).focus, 'task-search')
    await page.evaluate(() => {
      const w = window as any
      w.fixture.tasks[6].title = 'longTitle'.repeat(30)
      w.fixture.tasks[6].projectName = 'longProject'.repeat(30)
      w.fixture.tasks[6].revision++
    })
    await h.refresh()
    await settled()
    assert.ok((await position()).scrollWidth <= (await position()).width + 1)
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

test('宿主宽度和标题栏安全区变化时页签不被遮挡，导航不重复显示数量', async () => {
  const h = await uiHarness()
  try {
    for (const design of ['paper', 'celadon', 'inkstone']) {
    await h.frame.evaluate(design => { document.body.dataset.design = design }, design)
    for (const width of [1440, 1200, 1100, 1024, 902, 800, 390]) {
      await h.page.setViewportSize({ width, height: 960 })
      await h.frame.locator('[data-nav="tasks"]').scrollIntoViewIfNeeded()
      const boxes = await h.frame.evaluate(() => {
        const rect = (selector: string) => {
          const b = document.querySelector(selector)!.getBoundingClientRect()
          return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }
        }
        return { brand: rect('.brand'), strip: rect('.nav-strip'), first: rect('[data-nav="tasks"]'),
          actions: rect('.topbar-actions'), scroll: document.body.scrollWidth, width: innerWidth }
      })
      assert.ok(boxes.first.left >= boxes.strip.left - 1, `${width}px 首项被导航裁掉：${JSON.stringify(boxes)}`)
      if (boxes.first.top < boxes.brand.bottom && boxes.first.bottom > boxes.brand.top) {
        assert.ok(boxes.first.left >= boxes.brand.right, `${width}px 页签压住标题`)
        assert.ok(boxes.first.right <= boxes.actions.left, `${width}px 页签压住操作`)
      }
      assert.ok(boxes.scroll <= boxes.width + 1, `${width}px 整页横向溢出`)
    }
    assert.equal(await h.frame.locator('#nav-count').count(), 0)
    for (const width of [1440, 1024, 902, 390]) {
      await h.page.setViewportSize({ width, height: 960 })
      for (const leading of [160, 84, 0, 160, 0]) {
        await h.page.evaluate(leading => {
          const iframe = document.querySelector('iframe')!
          const channel = (window as any).messages.find((message: any) => message.channel)?.channel
          iframe.contentWindow!.postMessage({ channel, type: 'frame-insets', value: { leading, top: 48 } }, '*')
        }, leading)
        await h.frame.waitForFunction(leading =>
          Number(document.documentElement.style.getPropertyValue('--npc-frame-leading-clearance').replace('px', '')) === leading, leading)
        const bounds = await h.frame.locator('.brand').boundingBox()
        assert.ok(bounds)
        assert.ok(!leading || bounds.x >= leading || bounds.y >= 48, `${width}px 标题落在宿主按钮下：${JSON.stringify(bounds)}`)
        assert.ok(await h.frame.evaluate(() => document.body.scrollWidth <= innerWidth + 1))
      }
    }
    }
    await h.page.evaluate(() => {
      const iframe = document.querySelector('iframe')!
      const channel = (window as any).messages.find((message: any) => message.channel)?.channel
      iframe.contentWindow!.postMessage({ channel: 'wrong', type: 'frame-insets', value: { leading: 200, top: 48 } }, '*')
      iframe.contentWindow!.postMessage({ channel, type: 'frame-insets', value: { leading: -1, top: 48 } }, '*')
      iframe.contentWindow!.postMessage({ channel, type: 'frame-insets', value: { leading: '160', top: 48 } }, '*')
    })
    await h.frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await h.frame.evaluate(() => document.documentElement.style.getPropertyValue('--npc-frame-leading-clearance')), '0px')
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

test('同一渲染器按需正文、分页审计、变化刷新及失败重试', async () => {
  const browser = await chromium.launch({
    ...(process.env.NPC_CHROME_PATH ? { executablePath: process.env.NPC_CHROME_PATH } : { channel: 'chrome' }), headless: true,
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(new URL('../docs/ui-prototype/variant.html', import.meta.url).href, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.locator('body[data-ready="true"]').waitFor()
    const seed = await page.evaluate(() => (window as any).NPCAPI.read())
    seed.tasks.forEach((t: any, i: number) => { t.revision = 1; t.sessionId = 's1'; t.status = 'delivered'; t.id = `TASK-${i}` })
    const html = (await uiDocument()).replaceAll('__NPC_CHANNEL__', 'board-test')
    await page.route('http://localhost/**', route => route.fulfill({
      contentType: 'text/html', body: route.request().url().endsWith('/ui') ? html : '<body></body>',
    }))
    await page.goto('http://localhost/', { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.evaluate(({ seed }) => {
      const w = window as any
      w.fixture = seed
      w.messages = []
      w.failures = {}
      w.loaded = 2
      w.observed = false
      window.addEventListener('message', event => {
        const { id, action, payload } = event.data || {}
        if (!id) return
        w.messages.push({ action, payload })
        const summary = (t: any) => {
          const { rounds, acceptance, raw, delivery, audit, requirement, ...rest } = t
          return rest
        }
        let value: any = true
        if (action === 'appearance') value = { design: 'paper', layout: 'recommended', theme: 'light' }
        if (action === 'more-tasks') w.loaded = 4
        if (['summaries', 'changes', 'more-tasks'].includes(action)) value = {
          tasks: w.fixture.tasks.slice(0, w.loaded).map(summary), audit: [],
          projects: [], settings: { theme: 'light' }, hasMore: action !== 'more-tasks', storageWarning: '',
        }
        if (action === 'context') value = { court: seed.court, morning: seed.morning, settings: seed.settings }
        if (action === 'detail') {
          value = structuredClone(w.fixture.tasks.find((t: any) => t.id === payload.id))
          value.audit = []
          value.raw = { task: { notification: { state: w.observed ? 'observed' : 'pending' } }, events: [] }
          value.auditPage = { hasMore: true, nextCursor: 'audit-next' }
        }
        if (action === 'audit') value = { items: [{
          id: 'older', taskId: payload.id, at: '2026-11-23T00:00:00Z', kind: 'old-event', revision: 1, detail: '旧记事正文',
        }], hasMore: false, nextCursor: null }
        if (action === 'task-action' && payload.action === 'observed') w.observed = true
        ;(event.source as Window).postMessage({ channel: 'board-test', id, value, error: w.failures[action] }, '*')
      })
      const iframe = document.createElement('iframe')
      iframe.src = 'http://localhost/ui'
      iframe.style.cssText = 'width:1400px;height:900px'
      document.body.append(iframe)
    }, { seed })
    const frame = (await (await page.locator('iframe').elementHandle())!.contentFrame())!
    await frame.locator('body[data-ready="true"]').waitFor()
    await frame.locator('.rec-brief').waitFor()
    assert.equal(await page.evaluate(() => (window as any).messages.some((m: any) => m.action === 'snapshot')), false)
    assert.equal(await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'detail').length), 1)
    await frame.locator('[data-action="more-tasks"]').click()
    await frame.waitForFunction(() => document.querySelectorAll('[data-action="board-focus"]').length === 4)
    assert.equal(await frame.locator('[data-action="board-focus"]').count(), 4)
    await frame.locator('[data-action="task-detail"]').first().click()
    await frame.locator('#task-tab-history').click()
    await page.evaluate(() => { (window as any).failures.audit = '游标无效，请重新读取首页' })
    await frame.locator('[data-action="load-audit"]').click()
    await frame.locator('[data-action="load-audit"]').getByText('重试查阅旧记事').waitFor()
    await page.evaluate(() => { delete (window as any).failures.audit })
    await frame.locator('[data-action="load-audit"]').click()
    await frame.locator('.task-detail-panel').getByText('旧记事正文', { exact: false }).first().waitFor()
    await frame.locator('.task-detail-panel [data-action="close"]').first().click()
    await page.evaluate(() => { (window as any).failures.detail = '正文断连' })
    await frame.locator('[data-action="board-focus"][data-id="TASK-2"]').click()
    await frame.locator('[data-action="retry-detail"]').waitFor()
    await page.evaluate(() => { delete (window as any).failures.detail })
    await frame.locator('[data-action="retry-detail"]').click()
    await frame.locator('.rec-brief').waitFor()
    const detailCalls = await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'detail').length)
    await page.evaluate(() => {
      const t = (window as any).fixture.tasks[2]
      t.revision = 2
      t.requirement = '换版后的旨意正文'
    })
    await frame.evaluate(async () => { await (window as any).NPCAPI.refresh() })
    await frame.locator('.rec-brief').getByText('换版后的旨意正文').waitFor()
    assert.equal(await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'detail').length), detailCalls + 1)
    await frame.evaluate(async () => { await (window as any).NPCAPI.refresh() })
    assert.equal(await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'detail').length), detailCalls + 1)
    await frame.locator('[data-action="task-detail"]').first().click()
    await frame.locator('[data-action="observed"]').click()
    await frame.waitForFunction(() => (window as any).NPCAPI.read().tasks.find((t: any) => t.id === 'TASK-2')?.raw?.task.notification.state === 'observed')
    await frame.locator('[data-action="task-detail"]').first().click()
    await frame.locator('#task-tab-flow').click()
    await frame.locator('.task-detail-panel [data-action="node"]').first().click()
    await page.evaluate(() => { (window as any).fixture.tasks[2].revision = 3 })
    await frame.evaluate(async () => { await (window as any).NPCAPI.refresh() })
    await frame.waitForFunction(() => (window as any).NPCAPI.read().tasks.find((t: any) => t.id === 'TASK-2')?.revision === 3
      && !document.querySelector('.node-detail-panel .rec-pending'))
    await frame.locator('.node-detail-panel [data-action="close"]').first().click()
    await frame.locator('.task-detail-panel [data-action="close"]').first().click()
    await page.evaluate(() => { (window as any).failures.changes = '游标失效，请重新读取首页' })
    await frame.evaluate(async () => { await (window as any).NPCAPI.refresh() })
    await frame.locator('[data-action="retry-board"]').first().waitFor()
    await page.evaluate(() => { delete (window as any).failures.changes; (window as any).fixture.tasks[0].revision = 2 })
    await frame.locator('[data-action="retry-board"]').first().click()
    await frame.waitForFunction(() => !(window as any).NPCAPI.read().storageWarning)
    await page.evaluate(() => { (window as any).failures.detail = '深链接正文断连' })
    await frame.evaluate(() => { location.hash = 'task/TASK-5' })
    await frame.locator('[data-action="retry-detail"][data-id="TASK-5"]').waitFor()
    await page.evaluate(() => { delete (window as any).failures.detail })
    await frame.locator('[data-action="retry-detail"][data-id="TASK-5"]').click()
    await frame.locator('.rec-full').waitFor()
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
