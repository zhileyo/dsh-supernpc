import assert from 'node:assert/strict'
import { uiHarness } from './ui-test-harness.ts'

const h = await uiHarness()
try {
  const { frame, page } = h
  await h.route('audit', '#audit-date-trigger')
  const trigger = frame.locator('#audit-date-trigger')
  const popup = frame.locator('#audit-date-popup')
  const nav = (step: number) => popup.locator(`[data-action="audit-date-nav"][data-value="${step}"]`)
  const day = (date: string) => popup.locator(`[data-date="${date}"]`)
  assert.equal(await trigger.textContent(), '全部时间')
  await trigger.click()
  assert.equal(await popup.getAttribute('aria-label'), '选择时间范围')
  const currentYear = Number((await popup.locator('[data-audit-month="0"] option:checked').textContent())?.slice(0, 4))
  for (let year = currentYear; year !== 2026; year += year < 2026 ? 1 : -1) await nav(year < 2026 ? 12 : -12).click()
  await popup.locator('[data-audit-month="0"]').selectOption('10')
  assert.equal(await popup.locator('[data-audit-month="1"] option:checked').textContent(), '2026年 12月')
  await day('2026-11-25').click()
  assert.equal(await trigger.textContent(), '全部时间', '首选仅保留草稿')
  await day('2026-11-24').click()
  await frame.waitForFunction(() => document.querySelector('#audit-date-trigger')?.textContent === '2026/11/24 – 2026/11/25')
  assert.equal(await trigger.textContent(), '2026/11/24 – 2026/11/25')
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
  await trigger.click()
  const layout = await popup.evaluate(el => {
    const months = [...el.querySelectorAll('.audit-calendar-month')].map(month => month.getBoundingClientRect())
    const selected = el.querySelector('.audit-day.selected')!
    return { width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height,
      sameRow: months[0].top === months[1].top, radius: getComputedStyle(selected).borderRadius,
      aligned: Math.abs(el.getBoundingClientRect().left - document.querySelector('#audit-date-trigger')!.getBoundingClientRect().left) <= 1,
      left: el.getBoundingClientRect().left, triggerLeft: document.querySelector('#audit-date-trigger')!.getBoundingClientRect().left,
      visibleNotes: [...el.querySelectorAll('p,h3,h4')].length,
      iconLast: document.querySelector('#audit-date-trigger')?.lastElementChild?.classList.contains('icon') }
  })
  assert.equal(layout.width, 560)
  assert.ok(layout.height <= 380)
  assert.ok(layout.sameRow && layout.iconLast && layout.aligned, JSON.stringify(layout))
  assert.equal(layout.radius, '50%')
  assert.equal(layout.visibleNotes, 0)
  await page.screenshot({ path: '/tmp/npc-date-light.png', animations: 'disabled' })
  await day('2026-11-23').click()
  for (const [width, height] of [[900, 844], [390, 844], [900, 420], [1440, 960]]) {
    await page.setViewportSize({ width, height })
    await frame.waitForFunction(({ width, height }) => {
      const popup = document.querySelector('#audit-date-popup')!
      const r = popup.getBoundingClientRect()
      return popup.matches(':popover-open') && r.left >= 16 && r.right <= width - 16 + 1
        && r.top >= 16 && r.bottom <= height - 16 + 1
    }, { width, height })
    assert.equal(await popup.locator('[data-audit-month="0"] option:checked').textContent(), '2026年 11月')
    assert.equal(await day('2026-11-23').getAttribute('aria-pressed'), 'true')
    assert.ok((await popup.locator('[role="status"]').textContent())?.includes('已选 2026-11-23'))
  }
  await day('2026-11-24').click()
  await frame.waitForFunction(() => document.querySelector('#audit-date-trigger')?.textContent === '2026/11/23 – 2026/11/24')
  await trigger.click()
  await nav(1).click()
  assert.equal(await popup.locator('[data-audit-month="0"] option:checked').textContent(), '2026年 12月')
  assert.equal(await popup.locator('[data-audit-month="1"] option:checked').textContent(), '2027年 1月')
  await popup.locator('[data-audit-month="1"]').selectOption('1')
  assert.equal(await popup.locator('[data-audit-month="0"] option:checked').textContent(), '2027年 1月')
  await day('2027-01-31').focus()
  await day('2027-01-31').press('ArrowRight')
  assert.equal(await frame.evaluate(() => (document.activeElement as HTMLElement).dataset.date), '2027-02-01')
  await day('2027-02-01').press('ArrowDown')
  assert.equal(await frame.evaluate(() => (document.activeElement as HTMLElement).dataset.date), '2027-02-08')
  await day('2027-02-08').press('Escape')
  assert.equal(await trigger.evaluate(el => el === document.activeElement), true)
  for (const value of ['today', 'yesterday', '3', '7', 'all']) {
    await trigger.click()
    await popup.locator(`[data-action="audit-date-shortcut"][data-value="${value}"]`).click()
    await frame.waitForFunction(() => document.querySelector('#audit-date-trigger')?.getAttribute('aria-expanded') === 'false')
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    assert.ok(value === 'all' ? await trigger.textContent() === '全部时间' : /\d{4}\/\d{2}\/\d{2} – \d{4}\/\d{2}\/\d{2}/.test(await trigger.textContent() || ''))
  }
  await trigger.click()
  await frame.evaluate(() => { document.body.dataset.theme = 'dark' })
  await page.screenshot({ path: '/tmp/npc-date-dark.png', animations: 'disabled' })
  await popup.locator('[data-audit-month="0"]').press('Escape')
  for (const width of [480, 375]) {
    await page.setViewportSize({ width, height: 760 })
    await trigger.click()
    const bounds = await popup.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width && bounds.y >= 0 && bounds.y + bounds.height <= 760)
    assert.equal(await popup.evaluate(el => el.scrollWidth <= el.clientWidth), true, JSON.stringify(await popup.evaluate(el => ({
      width: el.clientWidth, scroll: el.scrollWidth,
      overflow: [...el.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > el.getBoundingClientRect().right).map(child => [child.className, child.getBoundingClientRect().width]),
    }))))
    if (width === 375) await page.screenshot({ path: '/tmp/npc-date-narrow.png', animations: 'disabled' })
    await popup.locator('[data-audit-month="0"]').press('Escape')
  }
  await page.setViewportSize({ width: 1440, height: 960 })
  await frame.locator('#project-filter-trigger').click()
  const projects = frame.locator('#project-filter-popup')
  await projects.locator('[data-project-option][value="p2"]').uncheck()
  await projects.locator('#project-filter-search').fill('文档')
  for (const [width, height] of [[900, 844], [390, 568], [1440, 960]]) {
    await page.setViewportSize({ width, height })
    await frame.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const bounds = await projects.boundingBox()
    assert.ok(bounds && bounds.x >= 16 && bounds.x + bounds.width <= width - 16 + 1
      && bounds.y >= 16 && bounds.y + bounds.height <= height - 16 + 1, JSON.stringify(bounds))
    assert.equal(await projects.locator('#project-filter-search').inputValue(), '文档')
    assert.equal(await projects.locator('[data-project-option][value="p2"]').isChecked(), false)
    assert.equal(await projects.locator('[data-project-option][value="p1"]').isChecked(), true)
  }
  await projects.locator('#project-filter-search').press('Escape')
  await projects.waitFor({ state: 'hidden' })
  assert.deepEqual(h.errors, [])
  console.log('日期控件：布局、范围、跨年、快捷项、键盘、明暗、窄屏及日期/项目浮层连续缩放保草稿通过')
  console.log(JSON.stringify(layout))
} finally {
  await h.close()
}
