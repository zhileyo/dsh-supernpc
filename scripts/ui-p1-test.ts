import assert from 'node:assert/strict'
import { chromium, type Frame } from 'playwright-core'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { uiDocument } from './ui-document.ts'

// 构建 UI 的真实 Chrome 回归；消息桥仅返回可控测试数据。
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
const failures: string[] = []
let passed = 0
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
page.setDefaultTimeout(4000)
const errors: string[] = []
page.on('pageerror', error => errors.push(error.message))
async function check(name: string, action: () => Promise<void>) {
  try { await action(); passed++; console.log(`通过：${name}`) }
  catch (error) { const message = `${name}：${String(error)}`; failures.push(message); console.error(message) }
}
try {
  await page.goto(new URL('../docs/ui-prototype/variant.html', import.meta.url).href, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.locator('body[data-ready="true"]').waitFor()
  const seed = await page.evaluate(() => (window as any).NPCAPI.read())
  seed.projects = [{ id: 'p1', name: '回归项目', path: '/tmp/onenpc-p1' }]
  seed.defaultProjectId = 'p1'
  seed.tasks.forEach((task: any) => {
    if (task.status === 'running') task.status = 'queued'
  })
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30000 })
  await page.evaluate(({ origin, seed }) => {
    const scope = window as any
    scope.fixture = seed
    scope.messages = []
    scope.createCount = 0
    scope.readCounts = { court: 0, morning: 0 }
    scope.acceptedId = '10000000-0000-4000-8000-000000000001'
    window.addEventListener('message', event => {
      const { channel, id, action, payload } = event.data || {}
      if (!id) return
      scope.messages.push({ action, payload })
      let value: any
      let error: string | undefined
      const tasks = () => {
        const items = structuredClone(scope.fixture.tasks)
        if (scope.receiptReady) items.push({ ...items.find((t: any) => t.id === 'TASK-024'), id: scope.acceptedId })
        return items
      }
      if (action === 'appearance') value = { design: 'paper', layout: 'recommended', theme: 'light' }
      else if (action === 'create') { scope.createCount++; value = scope.acceptedId }
      else if (['summaries', 'changes', 'more-tasks'].includes(action)) {
        if (scope.snapshotFail) error = '台账读取失败'
        else value = {
          tasks: tasks().map((task: any) => {
            const { rounds, raw, audit, delivery, acceptance, requirement, ...summary } = task
            return { ...summary, revision: task.revision ?? 1 }
          }),
          projects: scope.fixture.projects, defaultProjectId: scope.fixture.defaultProjectId,
          storageWarning: '', hasMore: false,
        }
      } else if (action === 'context') {
        const { court, morning, settings, projects, defaultProjectId, courtContext } = scope.fixture
        value = { court, morning, settings, projects, defaultProjectId, courtContext }
      } else if (action === 'detail') {
        if (scope.snapshotFail) error = '台账读取失败'
        else {
          value = tasks().find((task: any) => task.id === payload.id)
          if (value) value.revision ??= 1
          else error = '尚未读到此旨意'
        }
      } else if (action === 'audit') {
        value = { items: [], hasMore: false, nextCursor: null }
      } else if (action === 'export-task') {
        const task = tasks().find((task: any) => task.id === payload.id)
        value = task?.raw ?? { format: 'onenpc.v3', task, events: task?.audit ?? [] }
      } else if (action === 'export-audit') {
        value = tasks().flatMap((task: any) => task.audit ?? [])
      } else if (action === 'court' || action === 'morning') {
        scope.readCounts[action]++
        if (!scope.readReady) error = '当前会话不可用'
        else value = { [action]: scope.fixture[action] }
      } else value = true
      const recipient = event.source as Window
      recipient.postMessage({ channel, id, value, error }, '*')
    })
    const iframe = document.createElement('iframe')
    iframe.style.cssText = 'width:100%;height:100vh;border:0;display:block'
    document.body.style.margin = '0'
    iframe.src = `${origin}/ui`
    document.body.append(iframe)
  }, { origin, seed })
  const handle = await page.locator('iframe').elementHandle()
  const frame: Frame = (await handle!.contentFrame())!
  await frame.locator('body[data-ready="true"]').waitFor()
  const refresh = () => frame.evaluate(async () => { await (window as any).NPCAPI.snapshot() })
  await check('I05：已受理但查账失败不再颁旨', async () => {
    await frame.locator('[data-action="new"]').first().click()
    await frame.locator('#requirement').fill('修复非 CSV 产物')
    await page.evaluate(() => { (window as any).snapshotFail = true })
    await frame.locator('#new-form button[type="submit"]').click()
    await frame.locator('[data-action="check-receipt"]').waitFor()
    assert.equal(await frame.locator('#new-form').count(), 0)
    assert.ok((await frame.locator('[data-intake-receipt]').textContent())?.includes('10000000-0000-4000-8000-000000000001'))
    await frame.locator('[data-action="check-receipt"]').click()
    await frame.locator('[data-action="check-receipt"]:not([disabled])').waitFor()
    assert.equal(await page.evaluate(() => (window as any).createCount), 1)
    await page.evaluate(() => { const scope = window as any; scope.snapshotFail = false; scope.receiptReady = true })
    await frame.locator('[data-action="check-receipt"]').click()
    await frame.locator('[data-intake-receipt]').waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => (window as any).createCount), 1)
  })
  await page.evaluate(() => { const scope = window as any; scope.snapshotFail = false; scope.receiptReady = false })
  await refresh()
  await frame.evaluate(() => { location.hash = 'tasks' })
  await check('I05：查账成功但暂缺记录仍保留回执，关闭后可继续查账', async () => {
    await frame.locator('[data-action="new"]').first().click()
    await frame.locator('#requirement').fill('第二道旨意')
    await frame.locator('#new-form button[type="submit"]').click()
    await frame.locator('[data-intake-receipt]').waitFor()
    await frame.locator('#overlay-root [data-action="close"]').first().click()
    await frame.locator('[data-action="new"]').first().click()
    assert.equal(await frame.locator('#new-form').count(), 0)
    assert.equal(await page.evaluate(() => (window as any).createCount), 2)
    await page.evaluate(() => { (window as any).receiptReady = true })
    await frame.locator('[data-action="check-receipt"]').click()
    await frame.locator('[data-intake-receipt]').waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => (window as any).createCount), 2)
    await page.evaluate(() => { (window as any).receiptReady = false })
    await refresh()
  })
  await check('C02：路由奏卷不混入示例文件或提交结论', async () => {
    await page.evaluate(() => {
      const scope = window as any
      const t = scope.fixture.tasks.find((t: any) => t.id === 'TASK-024')
      t.delivery = '已交付 README.md 与 docs/guide.md，验证结果留档。'
      t.revision = (t.revision ?? 1) + 1
      t.rounds.at(-1).nodes.forEach((n: any) => {
        n.artifacts = n.artifacts.map((a: any, i: number) => ({ ...a, name: i ? 'docs/guide.md' : 'README.md' }))
      })
      t.raw = { task: { status: 'delivered' } }
    })
    await refresh()
    await frame.evaluate(() => { location.hash = 'task/TASK-024' })
    await frame.locator('.report').waitFor()
    const text = await frame.locator('.report').textContent()
    assert.ok(text?.includes('README.md'))
    assert.ok(!text?.includes('src/export/csv.js'))
    assert.ok(!text?.includes('tests/export.test.js'))
    assert.ok(!text?.includes('原型') && !text?.includes('示例'))
    assert.ok(text?.includes('未记录提交'))
    const downloadEvent = page.waitForEvent('download')
    await frame.locator('.report [data-action="export-report"]').click()
    const download = await downloadEvent
    const output = await readFile((await download.path())!, 'utf8')
    assert.ok(output.includes('已交付 README.md 与 docs/guide.md'))
    assert.ok(!output.includes('原型') && !output.includes('src/export/csv.js'))
    await frame.evaluate(() => { location.hash = 'tasks' })
    await frame.locator('[data-action="task-detail"][data-id="TASK-024"]').first().click()
    await frame.locator('#task-tab-evidence').click()
    const modal = await frame.locator('.task-detail-panel .drawer-body').textContent()
    assert.ok(modal?.includes('已交付 README.md 与 docs/guide.md'))
    assert.ok(!modal?.includes('src/export/csv.js') && !modal?.includes('原型') && !modal?.includes('模拟'))
    await frame.locator('.task-detail-panel [data-action="close"]').first().click()
  })
  await check('C02：直答路由、弹层和下载使用承办正文', async () => {
    await page.evaluate(() => {
      const t = (window as any).fixture.tasks.find((t: any) => t.id === 'TASK-024')
      t.tier = '直答'
      t.delivery = '承办回答：直接使用真实正文。'
      t.revision = (t.revision ?? 1) + 1
    })
    await refresh()
    await frame.evaluate(() => { location.hash = 'task/TASK-024' })
    await frame.locator('.report').waitFor()
    const text = await frame.locator('.report').textContent()
    assert.ok(text?.includes('承办回答：直接使用真实正文。') && text.includes('不适用'))
    assert.ok(!text?.includes('README.md') && !text?.includes('原型'))
    const event = page.waitForEvent('download')
    await frame.locator('.report [data-action="export-report"]').click()
    const download = await event
    assert.ok((await readFile((await download.path())!, 'utf8')).includes('承办回答：直接使用真实正文。'))
    await frame.evaluate(() => { location.hash = 'tasks' })
    await frame.locator('[data-action="task-detail"][data-id="TASK-024"]').first().click()
    await frame.locator('#task-tab-evidence').click()
    const modal = await frame.locator('.task-detail-panel .drawer-body').textContent()
    assert.ok(modal?.includes('承办回答：直接使用真实正文。') && modal.includes('无文件成果'))
    assert.ok(!modal?.includes('README.md') && !modal?.includes('原型'))
    await frame.locator('.task-detail-panel [data-action="close"]').first().click()
    await page.evaluate(() => {
      const task = (window as any).fixture.tasks.find((t: any) => t.id === 'TASK-024')
      task.tier = 'S1'
      task.revision++
    })
  })
  await check('C01：两布局同类按创建时间排序，待裁优先', async () => {
    await page.evaluate(() => {
      const scope = window as any
      const base = scope.fixture.tasks.find((t: any) => t.id === 'TASK-024')
      scope.fixture.tasks = [
        { ...base, id: 'ffffffff-0000-4000-8000-000000000001', title: '旧旨意', createdAt: '2026-11-20T10:00:00Z', at: '2026-11-20T10:00:00Z', status: 'delivered' },
        { ...base, id: '00000000-0000-4000-8000-000000000002', title: '新旨意', createdAt: '2026-11-23T10:00:00Z', at: '2026-11-23T10:00:00Z', status: 'delivered' },
        { ...base, id: '80000000-0000-4000-8000-000000000003', title: '待裁旨意', createdAt: '2026-11-19T10:00:00Z', at: '2026-11-19T10:00:00Z', status: 'stopped', stop: { reason: '需裁定', condition: '等待裁定' } },
      ]
      scope.receiptReady = false
    })
    await frame.evaluate(() => { location.hash = 'tasks' })
    await refresh()
    for (const layout of ['recommended', 'canvas']) {
      await frame.evaluate(layout => {
        document.body.dataset.layout = layout
        window.dispatchEvent(new Event('npc-data'))
      }, layout)
      const titles = await frame.locator('[data-action="board-focus"] strong').allTextContents()
      const actual = titles.join('|')
      assert.ok(actual.includes('待裁旨意') && actual.includes('新旨意') && actual.includes('旧旨意'))
      assert.ok(actual.indexOf('待裁旨意') < actual.indexOf('新旨意'))
      assert.ok(actual.indexOf('新旨意') < actual.indexOf('旧旨意'))
    }
  })
  const route = async (hash: string, selector: string) => {
    await frame.evaluate(hash => { location.hash = hash }, hash)
    await frame.locator(selector).waitFor()
  }
  await check('I03：无会话失败停止，朝议重取/朝报重新进入恢复，重绘不请求', async () => {
    for (const kind of ['court', 'morning']) {
      await page.evaluate(kind => {
        const scope = window as any
        delete scope.fixture[kind]
        scope.readReady = false
      }, kind)
      await refresh()
      await route(kind, `.${kind}-page`)
      const retry = frame.locator(`[data-${kind}="retry"]:not([disabled])`)
      if (kind === 'court') await retry.waitFor()
      else await frame.waitForFunction(() => document.querySelector('.morning-empty')?.textContent?.includes('会话'))
      const count = await page.evaluate(kind => (window as any).readCounts[kind], kind)
      await frame.evaluate(() => { for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('npc-data')) })
      await frame.waitForTimeout(100)
      assert.equal(await page.evaluate(kind => (window as any).readCounts[kind], kind), count)
      const retryRead = async () => {
        if (kind === 'court') await retry.click()
        else { await route('roles', '.roles-page'); await route('morning', '.morning-page') }
      }
      await retryRead()
      await page.waitForFunction(({ kind, count }) => (window as any).readCounts[kind] === count + 1, { kind, count })
      if (kind === 'court') await retry.waitFor()
      else await frame.waitForFunction(() => document.querySelector('.morning-empty')?.textContent?.includes('会话'))
      assert.equal(await page.evaluate(kind => (window as any).readCounts[kind], kind), count + 1)
      await page.evaluate(kind => {
        const scope = window as any
        scope.readReady = true
        scope.fixture[kind] = kind === 'court'
          ? { roster: [], topics: [], sessions: [], positions: {}, defaults: [], session: null }
          : { items: [], cats: [], sources: [], legacy: [], stats: { total: 0, byCat: {} }, status: 'never' }
      }, kind)
      await retryRead()
      if (kind === 'court') await frame.locator('[data-court="retry"]').waitFor({ state: 'hidden' })
      else {
        await frame.locator('.morning-list[aria-busy="false"]').waitFor()
        assert.equal(await frame.locator('[data-morning="refresh"],[data-morning="retry"]').count(), 0)
      }
      assert.equal(await page.evaluate(kind => (window as any).readCounts[kind], kind), count + 2)
    }
  })
  await page.setViewportSize({ width: 390, height: 568 })
  await check('L01：窄屏朝议和朝报保留可见主标题', async () => {
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 568 })
      for (const hash of ['court', 'morning']) {
        await route(hash, `.${hash}-page`)
        assert.equal(await frame.locator(`.${hash}-page h1`).isVisible(), true)
      }
    }
    await page.setViewportSize({ width: 390, height: 568 })
  })
  await check('L02：窄屏奏卷与节点正文占满宽度并可滚动', async () => {
    await frame.evaluate(() => { document.body.dataset.layout = 'canvas' })
    await route('task/00000000-0000-4000-8000-000000000002', '.task-detail-panel')
    for (const node of [false, true]) {
      if (node) {
        await frame.locator('#task-tab-flow').click()
        await frame.locator('.task-detail-panel [data-action="node"]').first().click()
      }
      const panel = frame.locator(node ? '.node-detail-panel' : '.task-detail-panel')
      const dimensions = await panel.evaluate(el => ({
        available: el.querySelector('.node-detail-layout')!.clientWidth,
        body: el.querySelector('.drawer-body')!.clientWidth,
        height: el.querySelector('.drawer-body')!.clientHeight,
        direction: el.querySelector('[role="tablist"]')!.getAttribute('aria-orientation'),
      }))
      assert.ok(dimensions.body >= dimensions.available - 2, JSON.stringify(dimensions))
      assert.ok(dimensions.height >= 180, JSON.stringify(dimensions))
      assert.equal(dimensions.direction, 'horizontal')
      for (const width of [320, 650]) {
        await page.setViewportSize({ width, height: 568 })
        const size = await panel.evaluate(el => ({
          available: el.querySelector('.node-detail-layout')!.clientWidth,
          body: el.querySelector('.drawer-body')!.clientWidth,
          height: el.querySelector('.drawer-body')!.clientHeight,
        }))
        assert.ok(size.body >= size.available - 2 && size.height >= 180, JSON.stringify(size))
      }
      await page.setViewportSize({ width: 390, height: 568 })
      if (node) {
        await panel.evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)) })
        await page.screenshot({ path: '/tmp/onenpc-p1-node.png' })
      }
      const tabs = panel.locator('[role="tab"]')
      await tabs.first().focus()
      await tabs.first().press('ArrowRight')
      assert.equal(await tabs.nth(1).getAttribute('aria-selected'), 'true')
      await page.setViewportSize({ width: 651, height: 768 })
      const direction = 'vertical'
      await panel.locator(`[role="tablist"][aria-orientation="${direction}"]`).waitFor()
      assert.equal(await panel.locator('[role="tablist"]').getAttribute('aria-orientation'), direction)
      await tabs.nth(1).press('ArrowDown')
      assert.equal(await tabs.nth(2).getAttribute('aria-selected'), 'true')
      await page.setViewportSize({ width: 390, height: 568 })
      await panel.locator('[role="tablist"][aria-orientation="horizontal"]').waitFor()
      await tabs.nth(2).press('Home')
      assert.equal(await tabs.first().getAttribute('aria-selected'), 'true')
    }
  })
  await check('L03：小屏与低高度下列表和正文可滚达', async () => {
    await route('tasks', '#task-search')
    await frame.evaluate(() => { document.body.dataset.layout = 'recommended'; window.dispatchEvent(new Event('npc-data')) })
    for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 568 }, { width: 650, height: 768 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 600 }]) {
      await page.setViewportSize(viewport)
      const areas = await frame.evaluate(() => ({
        list: document.querySelector('.rec-list')!.clientHeight,
        cards: [...document.querySelectorAll('.rec-brief-card-body')].map(el => el.clientHeight),
        main: getComputedStyle(document.getElementById('view')!).overflowY,
      }))
      assert.ok(areas.list >= 160, JSON.stringify(areas))
      assert.ok(areas.cards.every(height => height >= 160), JSON.stringify(areas))
      assert.equal(areas.main, 'auto')
      const bounds = await frame.evaluate(() => {
        const el = [...document.querySelectorAll('.rec-brief-card-body')].at(-1)!
        el.scrollIntoView({ block: 'end' })
        const rect = el.getBoundingClientRect()
        return { y: rect.y, height: rect.height }
      })
      assert.ok(bounds && bounds.y < viewport.height && bounds.y + bounds.height > 0, JSON.stringify(bounds))
      if (viewport.width === 390) await page.screenshot({ path: '/tmp/onenpc-p1-board.png' })
    }
  })
  await check('V01：六套配色辅助文字和危险按钮各状态≥4.5', async () => {
    await page.setViewportSize({ width: 1440, height: 960 })
    for (const design of ['paper', 'celadon', 'inkstone']) {
      for (const theme of ['light', 'dark']) {
        await frame.evaluate(({ design, theme }) => {
          document.body.dataset.design = design
          document.body.dataset.theme = theme
          let button = document.getElementById('contrast-danger')
          if (!button) {
            button = document.createElement('button')
            button.id = 'contrast-danger'
            button.className = 'button danger-button'
            button.textContent = '确认撤旨'
            document.getElementById('view')!.prepend(button)
            const badge = document.createElement('span')
            badge.id = 'contrast-badge'
            badge.className = 'badge danger'
            badge.textContent = '读取失败'
            document.getElementById('view')!.prepend(badge)
          }
        }, { design, theme })
        const measure = () => frame.evaluate(() => {
          const canvas = document.createElement('canvas')
          canvas.width = canvas.height = 1
          const context = canvas.getContext('2d')!
          const luminance = (color: string, background?: string) => {
            context.clearRect(0, 0, 1, 1)
            if (background) {
              context.fillStyle = background
              context.fillRect(0, 0, 1, 1)
            }
            context.fillStyle = color
            context.fillRect(0, 0, 1, 1)
            const rgb = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => {
              const value = v / 255
              return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
            })
            return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
          }
          const ratio = (a: string, b: string, background?: string) => {
            const first = luminance(a), second = luminance(b, background)
            return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
          }
          const css = getComputedStyle(document.body)
          const button = getComputedStyle(document.getElementById('contrast-danger')!)
          const badge = getComputedStyle(document.getElementById('contrast-badge')!)
          return {
            faint: ['--bg', '--surface', '--raised'].map(token => ratio(css.getPropertyValue('--faint'), css.getPropertyValue(token))),
            button: ratio(button.color, button.backgroundColor),
            error: ['--bg', '--surface', '--raised'].map(token => ratio(css.getPropertyValue('--danger'), css.getPropertyValue(token))),
            badge: ['--bg', '--surface', '--raised'].map(token => ratio(badge.color, badge.backgroundColor, css.getPropertyValue(token))),
          }
        })
        const danger = frame.locator('#contrast-danger')
        for (const state of ['default', 'hover', 'focus']) {
          await page.mouse.move(0, 0)
          await danger.evaluate(el => (el as HTMLElement).blur())
          if (state === 'hover') await danger.hover()
          if (state === 'focus') await danger.focus()
          await frame.waitForTimeout(200)
          const ratios = await measure()
          assert.ok([...ratios.faint, ...ratios.error, ...ratios.badge, ratios.button].every(value => value >= 4.5), `${design}/${theme}/${state}: ${JSON.stringify(ratios)}`)
        }
      }
    }
  })
  assert.deepEqual(errors, [], '页面脚本错误')
} finally {
  await browser.close()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}
console.log(`P1 浏览器回归：${passed} 项通过，${failures.length} 项失败`)
assert.deepEqual(failures, [])
