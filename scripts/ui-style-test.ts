import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

// 真实 Chrome 样式回归；数据来自独立原型，不代表宿主或真实模型交付。
const browser = await chromium.launch({
  ...(process.env.NPC_CHROME_PATH ? { executablePath: process.env.NPC_CHROME_PATH } : { channel: 'chrome' }),
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' })
page.setDefaultTimeout(5000)
const failures: string[] = []
let passed = 0
async function check(name: string, action: () => Promise<void>) {
  try { await action(); passed++; console.log(`通过：${name}`) }
  catch (error) { failures.push(`${name}: ${String(error)}`); console.error(failures.at(-1)) }
}
try {
  await page.goto(new URL('../docs/ui-prototype/variant.html', import.meta.url).href, { waitUntil: 'domcontentloaded', timeout: 15000 })
  await page.locator('body[data-ready="true"]').waitFor()
  for (const design of ['paper', 'celadon', 'inkstone']) {
    for (const theme of ['light', 'dark']) {
      await page.evaluate(({ design, theme }) => {
        document.body.dataset.design = design
        document.body.dataset.theme = theme
      }, { design, theme })
      await page.waitForFunction(() => {
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--control-line')
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
        return getComputedStyle(document.querySelector('.search-field')!).borderTopColor === `rgb(${r}, ${g}, ${b})`
      }, undefined, { timeout: 4000, polling: 50 })
      await check(`${design}/${theme}：字号、控件与状态色可读`, async () => {
        const result = await page.evaluate(() => {
          const root = getComputedStyle(document.body)
          const luminance = (color: string, background?: string) => {
            const ctx = document.createElement('canvas').getContext('2d')!
            if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, 1, 1) }
            ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1)
            const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => {
              const x = v / 255
              return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4
            })
            return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722
          }
          const ratio = (a: string, b: string, background?: string) => {
            const x = luminance(a), y = luminance(b, background)
            return (Math.max(x, y) + .05) / (Math.min(x, y) + .05)
          }
          const token = (name: string) => root.getPropertyValue(name).trim()
          const backgrounds = ['--bg', '--surface', '--raised'].map(token)
          const text = ['--primary', '--success', '--danger', '--muted', '--faint'].flatMap(name =>
            backgrounds.flatMap(bg => [ratio(token(name), bg), ratio(token(name), `color-mix(in srgb, ${token(name)} 10%, transparent)`, bg)]))
          const boundary = backgrounds.map(bg => ratio(token('--control-line'), bg))
          const actualBoundary = [...document.querySelectorAll('.button:not(.ghost), .search-field, .rec-step')]
            .flatMap(el => backgrounds.map(bg => ratio(getComputedStyle(el).borderTopColor, bg)))
          const small = [...document.querySelectorAll<HTMLElement>('#view *, .topbar *')]
            .filter(el => el.getClientRects().length && [...el.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()))
            .filter(el => parseFloat(getComputedStyle(el).fontSize) < 12).map(el => el.className)
          return {
            text, boundary, actualBoundary, small,
            colors: ['--primary', '--success', '--danger'].map(token),
          }
        })
        assert.deepEqual(result.small, [])
        assert.equal(new Set(result.colors).size, 3)
        assert.ok(result.text.every(n => n >= 4.5), `小字最小对比度 ${Math.min(...result.text)}`)
        assert.ok(result.boundary.every(n => n >= 3), `边界最小对比度 ${Math.min(...result.boundary)}`)
        assert.ok(result.actualBoundary.every(n => n >= 3), `实际控件边界最小对比度 ${Math.min(...result.actualBoundary)}`)
        const input = page.locator('#task-search')
        await input.focus()
        const focus = await input.evaluate(el => {
          const css = getComputedStyle(el.closest('.search-field')!)
          return { style: css.outlineStyle, width: parseFloat(css.outlineWidth) }
        })
        assert.ok(focus.style !== 'none' && focus.width >= 2)
      })
    }
  }
  await check('T04：公文可读宽度与代码横向滚动、缩进保真', async () => {
    await page.locator('.rec-row[data-id="TASK-024"]').click()
    await page.locator('[data-action="task-detail"][data-id="TASK-024"]').first().click()
    await page.locator('#task-tab-flow').click()
    await page.locator('.task-detail-panel [data-action="node"]').filter({ hasText: '工部' }).first().click()
    await page.getByRole('tab', { name: '奉行上下文', exact: true }).click()
    const prose = await page.locator('.document > pre').first().evaluate(el => {
      const css = getComputedStyle(el)
      return { font: parseFloat(css.fontSize), line: parseFloat(css.lineHeight), width: css.maxWidth, white: css.whiteSpace }
    })
    assert.ok(prose.font >= 14 && prose.line / prose.font >= 1.7)
    assert.notEqual(prose.width, 'none')
    assert.equal(prose.white, 'pre-wrap')
    await page.getByRole('tab', { name: '回奏与成果', exact: true }).click()
    const code = page.locator('.artifact pre').first()
    await code.waitFor()
    const sample = `{\n    "中文English123": "${'无空格/long-path/'.repeat(80)}"\n}\n+    indented diff`
    await code.evaluate((el, sample) => { el.textContent = sample }, sample)
    const result = await code.evaluate(el => {
      const css = getComputedStyle(el)
      return { white: css.whiteSpace, wrap: css.overflowWrap, overflow: css.overflowX, scroll: el.scrollWidth, width: el.clientWidth, text: el.textContent }
    })
    assert.equal(result.white, 'pre')
    assert.equal(result.wrap, 'normal')
    assert.equal(result.overflow, 'auto')
    assert.ok(result.scroll > result.width)
    assert.equal(result.text, sample)
    await code.evaluate(el => { el.scrollLeft = 300 })
    assert.ok(await code.evaluate(el => el.scrollLeft) > 0)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { root } = await cdp.send('DOM.getDocument')
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.artifact pre' })
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId })
    assert.ok(fonts.length > 0)
    console.log(`当前系统代码实际字体：${fonts.map(font => `${font.familyName}(${font.glyphCount})`).join(', ')}`)
    await cdp.detach()
    await code.evaluate(el => el.classList.add('soft-wrap'))
    assert.equal(await code.evaluate(el => getComputedStyle(el).whiteSpace), 'pre-wrap')
    assert.equal(await code.textContent(), sample)
    await page.locator('.node-detail-panel [data-action="close"]').first().click()
    await page.keyboard.press('Escape')
  })
  await check('V05：六套配色发言强调是合法阴影列表', async () => {
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.locator('[data-nav="court"]').click()
    await page.locator('.court-seat').first().waitFor()
    for (const design of ['paper', 'celadon', 'inkstone']) {
      for (const theme of ['light', 'dark']) {
        await page.evaluate(({ design, theme }) => {
          document.body.dataset.design = design
          document.body.dataset.theme = theme
          document.querySelector('.court-seat')!.classList.add('speaking')
        }, { design, theme })
        assert.notEqual(await page.locator('.court-seat.speaking').first().evaluate(el => getComputedStyle(el).boxShadow), 'none')
      }
    }
  })
  await check('L04/L06：窄屏单列、宽屏壳不限制流程画布', async () => {
    await page.keyboard.press('Escape')
    await page.locator('[data-nav="tasks"]').click()
    await page.waitForFunction(() => document.body.dataset.view === 'board')
    for (const width of [320, 390, 600, 768]) {
      await page.setViewportSize({ width, height: 844 })
      await page.waitForFunction(width => innerWidth === width && matchMedia('(max-width:768px)').matches, width)
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      const size = await page.locator('.rec-brief-cards').evaluate(el => ({
        columns: getComputedStyle(el).gridTemplateColumns.split(' ').length,
        bodies: [...el.querySelectorAll('.rec-brief-card-body')].map(body => body.clientHeight),
        details: [...el.querySelectorAll('.rec-brief-card-body')].map(body => ({
          minHeight: getComputedStyle(body).minHeight, height: getComputedStyle(body).height,
          display: getComputedStyle(body).display, visible: body.checkVisibility(),
        })),
      }))
      assert.equal(size.columns, 1)
      assert.ok(size.bodies.every(n => n >= 160), JSON.stringify({ width, size }))
    }
    await page.setViewportSize({ width: 2560, height: 1080 })
    assert.equal(await page.locator('#view').evaluate(el => getComputedStyle(el).maxWidth), 'none')
    assert.equal(await page.locator('.rec-brief-cards').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 2)
    await page.screenshot({ path: '/tmp/onenpc-style-wide.png' })
  })
  await check('共享类：E 计数栏、帮助、等待通知、日志筛选有界且可见', async () => {
    // Explicit CSS fixtures cover main's markup contracts independently of its parallel integration.
    await page.setViewportSize({ width: 1440, height: 960 })
    await page.evaluate(() => {
      if (!document.querySelector('.rec-inbox > .collection-footer')) {
        const footer = document.createElement('div')
        footer.className = 'collection-footer'
        footer.innerHTML = '显示 50/100 道旨意<button class="button">再看 50 道</button>'
        footer.dataset.styleFixture = 'true'
        document.querySelector('.rec-inbox')!.append(footer)
      }
    })
    const footer = await page.locator('.rec-inbox > .collection-footer').evaluate(el => {
      const rect = el.getBoundingClientRect()
      const main = el.parentElement!.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom, mainBottom: main.bottom }
    })
    assert.ok(footer.top > 0 && footer.bottom <= footer.mainBottom, JSON.stringify(footer))
    await page.locator('[data-nav="audit"]').click()
    await page.locator('.audit-panel').waitFor()
    await page.locator('.audit-search-toolbar').waitFor()
    for (const viewport of [{ width: 1440, height: 960 }, { width: 390, height: 568 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(viewport)
      const size = await page.locator('.audit-page').evaluate(el => ({
        filterHeight: el.querySelector('.audit-search-toolbar')!.clientHeight,
        logHeight: el.querySelector('.audit-panel .menu-scroll, .audit-list')!.clientHeight,
        scrollWidth: document.documentElement.scrollWidth, width: innerWidth,
      }))
      assert.ok(size.filterHeight <= 100, JSON.stringify({ viewport, ...size }))
      assert.ok(size.logHeight >= 160)
      assert.ok(size.scrollWidth <= size.width, JSON.stringify({ viewport, ...size }))
    }
    await page.evaluate(() => {
      let status = document.querySelector<HTMLElement>('.operation-status')
      if (!status) { status = document.createElement('div'); status.className = 'operation-status'; document.body.append(status) }
      status.hidden = false
      status.textContent = '正在核对续办'
      const error = document.createElement('p')
      error.className = 'field-error'
      error.id = 'style-empty-error'
      document.body.append(error)
      const toast = document.getElementById('toast')!
      toast.hidden = false
      toast.innerHTML = '保留反馈<button type="button">关闭</button>'
    })
    assert.equal(await page.locator('#style-empty-error').isVisible(), false)
    const notification = await page.locator('.operation-status').evaluate(el => {
      const rect = el.getBoundingClientRect()
      return { y: rect.y, bottom: rect.bottom, height: rect.height }
    })
    assert.ok(notification.y >= 0 && notification.bottom <= 390 && notification.height >= 32)
    assert.ok(await page.locator('#toast button').isVisible())
    await page.keyboard.press('Tab')
    await page.locator('#toast button').focus()
    assert.notEqual(await page.locator('#toast button').evaluate(el => getComputedStyle(el).outlineStyle), 'none')
    await page.screenshot({ path: '/tmp/onenpc-style-feedback.png' })
  })
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.operation-status')!.hidden = true
    document.getElementById('toast')!.hidden = true
  })
  await page.locator('[data-nav="tasks"]').click()
  for (const layout of ['recommended', 'canvas']) {
    await page.setViewportSize({ width: 1440, height: 960 })
    // 样式检查直接打开目标布局，不把设置预览误当成已保存后的正文。
    const url = new URL('../docs/ui-prototype/variant.html', import.meta.url)
    url.searchParams.set('layout', layout)
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15000 })
    await page.locator(`body[data-layout="${layout}"]`).waitFor()
    await page.locator('body[data-ready="true"]').waitFor()
    await page.locator(layout === 'recommended' ? '.rec-brief-cards' : '.canvas-main').waitFor()
    await check(`${layout}：两布局 320/390/768/1440 宽度无整页横向溢出`, async () => {
      for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 844 })
        const size = await page.locator('body').evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }))
        assert.ok(size.scroll <= size.width + 1, JSON.stringify({ layout, viewportWidth: width, ...size }))
        if (width === 390) await page.screenshot({ path: `/tmp/onenpc-style-${layout}-narrow.png` })
      }
    })
    await check(`${layout}：200% 等效布局视口与 DPR 下正文/控件仍可达`, async () => {
      const cdp = await page.context().newCDPSession(page)
      try {
        // A 1440x960 physical viewport at DPR 2 has a 720x480 CSS layout viewport.
        // This verifies zoom-equivalent reflow, not the desktop browser's menu or OS text scaling.
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 480, deviceScaleFactor: 2, mobile: false })
        await page.waitForFunction(() => innerWidth === 720 && innerHeight === 480 && devicePixelRatio === 2)
        const dimensions = await page.locator('body').evaluate(el => ({
          width: el.clientWidth, scroll: el.scrollWidth,
          size: parseFloat(getComputedStyle(el).fontSize),
        }))
        assert.ok(dimensions.scroll <= dimensions.width + 1)
        assert.ok(dimensions.size >= 14)
        await page.locator(layout === 'recommended' ? '.rec-brief-card-body' : '.canvas-main > header').first().scrollIntoViewIfNeeded()
        assert.ok(await page.locator('[data-action="task-detail"]').first().isVisible())
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride')
        await cdp.detach()
      }
    })
  }
} finally { await browser.close() }
console.log(`样式浏览器回归：${passed} 项通过，${failures.length} 项失败；仅当前 OS 的 Chrome，不代表 Windows/Linux 实机`)
assert.deepEqual(failures, [])
