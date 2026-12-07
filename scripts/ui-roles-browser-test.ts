import test from 'node:test'
import assert from 'node:assert/strict'
import { uiHarness } from './ui-test-harness.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { officialRole } from '../src/role-config.ts'
import { rolePromptSource } from '../src/role-config.ts'
import { chromium } from 'playwright-core'

test('独立原型旧官方全文精确升级，自定全文与其他字段和版本保留', async () => {
  const browser = await chromium.launch({
    ...(process.env.NPC_CHROME_PATH ? { executablePath: process.env.NPC_CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
  })
  try {
    const page = await browser.newPage()
    await page.goto(new URL('../docs/ui-prototype/variant.html', import.meta.url).href)
    await page.locator('body[data-ready="true"]').waitFor()
    await page.evaluate(({ old, custom }) => {
      const w = window as any
      const db = w.NPCAPI.read()
      db.roles = [
        { ...w.NPCRolePrompts.roles['中书令'], id: '中书令', name: '承旨官', instructions: '保留偏好', revision: 7,
          model: { provider: 'p', model: 'm' }, prompt: old, customized: true },
        { id: '工部尚书', name: '工部尚书', revision: 9, prompt: custom },
      ]
      localStorage.setItem(w.NPCPrototypeStorageKey || 'dsh-supernpc-ui-prototype-v1', JSON.stringify(db))
    }, { old: rolePromptSource.roles['中书令'].prompt, custom: rolePromptSource.roles['工部尚书'].prompt + '\n自定补充' })
    await page.reload()
    await page.locator('body[data-ready="true"]').waitFor()
    const configs = await page.evaluate(async () => {
      const w = window as any
      return [await w.NPCAPI.roleConfig('中书令'), await w.NPCAPI.roleConfig('工部尚书')]
    })
    assert.equal(configs[0].config.prompt, officialRole('中书令').prompt)
    assert.equal(configs[0].config.name, '承旨官')
    assert.equal(configs[0].config.instructions, '保留偏好')
    assert.equal(configs[0].config.revision, 7)
    assert.deepEqual(configs[0].config.model, { provider: 'p', model: 'm' })
    assert.equal(configs[1].config.prompt, rolePromptSource.roles['工部尚书'].prompt + '\n自定补充')
    assert.equal(configs[1].config.revision, 9)
  } finally { await browser.close() }
})

test('角色卡片打开底部配置，保存模型与信息，失败保留草稿，恢复官方配置；窄屏与键盘可用', async () => {
  const h = await uiHarness()
  try {
    await h.route('roles', '.roles-grid')
    await h.frame.waitForFunction(() => [...document.querySelectorAll('.roles-page .reveal')].every(el => Number(getComputedStyle(el).opacity) > .99))
    await h.page.screenshot({ path: join(tmpdir(), 'npc-role-cards.png') })
    const card = h.frame.locator('.role-card').first()
    const unavailable = h.frame.locator('.role-card').filter({ has: h.frame.locator('.role-card-main[data-role="尚书令"]') })
    assert.equal(await unavailable.locator('[data-action="new-role"]').count(), 1)
    assert.equal(await unavailable.locator('[data-action="role-config"]').count(), 1)
    assert.equal(await card.locator('.role-model').count(), 0)
    assert.doesNotMatch(await card.innerText(), /官方配置|跟随来源会话|自定配置/)
    await card.locator('.role-card-main').click()
    const form = h.frame.locator('#role-config-form')
    await form.waitFor()
    assert.equal(await form.locator('[name="name"]').inputValue(), '中书令')
    assert.equal(await form.locator('[name="model"]').inputValue(), '')
    const original = officialRole('中书令').prompt!
    assert.equal(await form.locator('[name="prompt"]').inputValue(), original)
    assert.equal(await form.locator('[maxlength]').count(), 0)
    assert.equal(await form.locator('#role-prompt-count').innerText(), `${original.length} 字`)
    assert.match(await form.innerText(), /官方配置/)
    await h.frame.waitForFunction(() => {
      const bounds = document.querySelector('.role-config-panel')!.getBoundingClientRect()
      return bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth
    })
    await h.page.screenshot({ path: join(tmpdir(), 'npc-role-sheet.png') })
    await form.locator('[name="model"]').selectOption({ label: '测试提供方 · m' })
    await form.locator('[name="name"]').fill('承旨官')
    const instructions = '先核对原旨再奏'.repeat(1000)
    await form.locator('[name="instructions"]').fill(instructions)
    const edited = '\n  完整自定规程\n' + original + '\n  ' + '逐条核对；'.repeat(12000) + '  尾部\n'
    await form.locator('[name="prompt"]').fill(edited)
    await h.page.evaluate(() => { (window as any).failures['save-role-config'] = '模型提供方不可用' })
    await form.locator('button[type="submit"]').click()
    await form.locator('#form-error').getByText('模型提供方不可用').waitFor()
    assert.equal(await form.locator('[name="name"]').inputValue(), '承旨官')
    assert.equal(await form.locator('[name="prompt"]').inputValue(), edited)
    assert.equal(await form.locator('button[type="submit"]').isDisabled(), false)
    await h.page.evaluate(() => { delete (window as any).failures['save-role-config'] })
    await form.locator('button[type="submit"]').click()
    await form.waitFor({ state: 'detached' })
    await card.getByText('承旨官', { exact: true }).waitFor()
    assert.equal(await card.locator('.role-model').innerText(), 'm')
    assert.equal(await card.locator('.role-model').getAttribute('title'), 'p · m')
    const saved = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'save-role-config').at(-1).payload)
    assert.equal(saved.sessionId, 's1')
    assert.deepEqual(saved.fields.model, { provider: 'p', model: 'm' })
    assert.equal(saved.fields.instructions, instructions)
    assert.equal(saved.fields.prompt, edited)
    await card.locator('.role-card-main').focus()
    await h.page.keyboard.press('Enter')
    await form.waitFor()
    assert.equal(await form.locator('[name="prompt"]').inputValue(), edited)
    await h.frame.locator('[data-action="role-default"]').click()
    assert.equal(await form.locator('[name="prompt"]').inputValue(), original)
    assert.equal(await form.locator('#role-prompt-count').innerText(), `${original.length} 字`)
    assert.equal(await form.locator('[name="name"]').inputValue(), '中书令')
    assert.equal(await form.locator('[name="model"]').inputValue(), '')
    await form.locator('button[type="submit"]').click()
    await form.waitFor({ state: 'detached' })
    const reset = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'save-role-config').at(-1).payload)
    assert.equal(reset.fields, null)
    assert.equal(await card.locator('.role-model').count(), 0)
    await h.page.setViewportSize({ width: 390, height: 844 })
    await card.locator('.role-card-main').click()
    await form.waitFor()
    const dimensions = await h.frame.evaluate(() => ({
      width: innerWidth, scroll: document.documentElement.scrollWidth,
      appInert: document.querySelector('.app')?.hasAttribute('inert'),
    }))
    assert.ok(dimensions.scroll <= dimensions.width)
    assert.equal(dimensions.appInert, true)
    await form.locator('button[type="submit"]').scrollIntoViewIfNeeded()
    const footer = await form.locator('button[type="submit"]').boundingBox()
    assert.ok(footer && footer.y + footer.height <= 844)
    await h.page.screenshot({ path: join(tmpdir(), 'npc-role-sheet-mobile.png') })
    await h.page.keyboard.press('Escape')
    await form.waitFor({ state: 'detached' })
    assert.equal(await h.frame.evaluate(() => document.activeElement?.getAttribute('data-action')), 'role-config')
    await h.page.setViewportSize({ width: 1440, height: 960 })
    for (const design of ['paper', 'celadon', 'inkstone']) {
      for (const layout of ['recommended', 'canvas']) {
        await h.frame.evaluate(({ design, layout }) => {
          document.body.dataset.design = design
          document.body.dataset.layout = layout
          document.body.dataset.theme = design === 'inkstone' ? 'dark' : 'light'
        }, { design, layout })
        await card.locator('.role-card-main').click()
        await form.waitFor()
        await h.frame.waitForFunction(() => {
          const bounds = document.querySelector('.role-config-panel')!.getBoundingClientRect()
          return bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.left >= 0 && bounds.right <= innerWidth
        })
        assert.equal(await form.locator('button[type="submit"]').isVisible(), true)
        if (design === 'inkstone') await h.page.screenshot({ path: join(tmpdir(), 'npc-role-sheet-dark.png') })
        await h.page.keyboard.press('Escape')
        await form.waitFor({ state: 'detached' })
      }
    }
    const before = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'role-config').length)
    await card.locator('[data-action="new-role"]').click()
    await h.frame.locator('#new-form').waitFor()
    assert.equal(await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'role-config').length), before)
    assert.deepEqual(h.errors, [])
  } catch (error) {
    console.error({ error, errors: h.errors })
    throw error
  } finally { await h.close() }
})
