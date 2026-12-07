import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from 'playwright-core'
import { uiHarness } from './ui-test-harness.ts'

test('正式面板与原型三主题两布局的导航、选旨和外观字段一致', { timeout: 120000 }, async () => {
  const h = await uiHarness()
  const screenshots = await mkdtemp(join(tmpdir(), 'onenpc-ui-fidelity-'))
  let reference: Page | undefined
  const errors: string[] = []
  const appearanceMarkup = (el: Element) => ({
    markup: [...el.children].filter(child => child.id !== '' || child.tagName === 'LABEL')
      .map(child => child.outerHTML).join('').replace(/ selected(?:="")?/g, ''),
    values: [...el.querySelectorAll('select')].map(field => ({ id: field.id, value: field.value })),
  })
  try {
    reference = await h.page.context().browser()!.newPage()
    reference.on('pageerror', error => errors.push(error.message))
    for (const design of ['paper', 'celadon', 'inkstone']) {
      for (const layout of ['recommended', 'canvas']) {
        await h.page.setViewportSize({ width: 1440, height: 960 })
        await h.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
        await h.frame.getByRole('tab', { name: '界面与数据', exact: true }).click()
        await h.frame.locator('#design-choice').selectOption(design)
        await h.frame.waitForFunction(() => !document.querySelector<HTMLSelectElement>('#layout-choice')?.disabled)
        await h.frame.locator('#layout-choice').selectOption(layout)
        await h.frame.waitForFunction(() => !document.querySelector<HTMLSelectElement>('#layout-choice')?.disabled)
        const controls = await h.frame.locator('[data-settings-section="appearance"] .form-body').evaluate(appearanceMarkup)
        await h.frame.getByRole('button', { name: '关闭朝廷设置', exact: true }).click()
        await h.frame.locator(layout === 'recommended' ? '.rec-brief' : '.canvas-main').waitFor()

        await reference.setViewportSize({ width: 1440, height: 960 })
        const url = new URL('../docs/ui-prototype/variant.html', import.meta.url)
        url.search = `?design=${design}&layout=${layout}`
        await reference.goto(url.href, { waitUntil: 'domcontentloaded' })
        await reference.locator('body[data-ready="true"]').waitFor()
        // 两端使用正式适配器同一次快照，只比较渲染，不把夹具当作真实交旨。
        const snapshot = await h.frame.evaluate(() => (window as any).NPCAPI.read())
        await reference.evaluate(snapshot => {
          const api = (window as any).NPCAPI
          api.run = () => {}
          api.read = () => snapshot
          api.detail = async (id: string) => snapshot.tasks.find((task: any) => task.id === id)
          window.dispatchEvent(new Event('npc-data'))
        }, snapshot)
        await reference.getByRole('button', { name: '朝廷设置', exact: true }).click()
        await reference.getByRole('tab', { name: '界面与数据', exact: true }).click()
        assert.deepEqual(await reference.locator('[data-settings-section="appearance"] .form-body').evaluate(appearanceMarkup), controls)
        await reference.getByRole('button', { name: '关闭朝廷设置', exact: true }).click()

        for (const width of [1440, 390]) {
          await h.page.setViewportSize({ width, height: 960 })
          await reference.setViewportSize({ width, height: 960 })
          await h.frame.locator('#view').focus()
          await reference.locator('#view').focus()
          await h.page.mouse.move(0, 900)
          await reference.mouse.move(0, 900)
          const selectors = ['.topbar', layout === 'recommended' ? '.rec-row.selected' : '.canvas-task-strip .selected']
          for (const selector of selectors) {
            const actual = await h.frame.locator(selector).screenshot({
              animations: 'disabled', path: join(screenshots, `${design}-${layout}-${width}-${selector === '.topbar' ? 'nav' : 'task'}-actual.png`),
            })
            const expected = await reference.locator(selector).screenshot({
              animations: 'disabled', path: join(screenshots, `${design}-${layout}-${width}-${selector === '.topbar' ? 'nav' : 'task'}-reference.png`),
            })
            assert.ok(actual.equals(expected), `${design}/${layout}/${width}px ${selector} 像素不同，见 ${screenshots}`)
          }
          assert.ok(await h.frame.evaluate(() => document.body.scrollWidth <= innerWidth + 1))
        }
      }
    }
    assert.deepEqual(h.errors, [])
    assert.deepEqual(errors, [])
    console.log(`原型/正式面板对照截图：${screenshots}`)
  } catch (error) {
    console.error(error)
    throw error
  } finally {
    await reference?.close()
    await h.close()
  }
})
