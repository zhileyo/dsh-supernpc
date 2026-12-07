import { chromium } from 'playwright-core'
import { readFile, mkdtemp } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const screenshots = await mkdtemp(join(tmpdir(), 'npc-ui-host-'))
const browser = await chromium.launch({
  ...(process.env.NPC_CHROME_PATH ? { executablePath: process.env.NPC_CHROME_PATH } : { channel: 'chrome' }),
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
page.setDefaultTimeout(6000)
const errors: string[] = []
page.on('pageerror', e => errors.push(e.message))
try {
  const runtime = process.env.NPC_RUNTIME_DIR ? resolve(process.env.NPC_RUNTIME_DIR) : resolve(import.meta.dirname, '../.runtime')
  await page.goto((await readFile(join(runtime, 'preview-url'), 'utf8')).trim())
  await page.getByRole('dialog').first().waitFor()
  if (await page.getByRole('button', { name: '继续', exact: true }).count()) {
    await page.getByRole('button', { name: '继续', exact: true }).click()
    await page.getByText('预览版说明', { exact: true }).waitFor({ state: 'hidden' })
    await page.getByRole('dialog').first().waitFor()
  }
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /三省六部/ }).click()
  assert.equal(await page.getByLabel('来源会话', { exact: true }).count(), 0)
  const frame = page.frameLocator('iframe[title="三省六部"]')
  await frame.locator('.rec-row').first().waitFor()
  await frame.locator('body[data-ready="true"]').waitFor()
  const appearanceTools = async (open: boolean) => {
    const isOpen = await frame.locator('.settings-detail-panel').count() > 0
    if (open) {
      if (!isOpen) await frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
      await frame.getByRole('tab', { name: '界面与数据', exact: true }).click()
    } else if (isOpen) await frame.getByRole('button', { name: '关闭朝廷设置', exact: true }).click()
  }
  assert.ok(await frame.locator('.rec-row').count())
  const combinations: { design?: string; layout?: string; bg: string; width: number; contentWidth: number }[] = []
  for (const design of ['paper', 'celadon', 'inkstone']) {
    await appearanceTools(true)
    await frame.getByLabel('主题', { exact: true }).selectOption(design)
    for (const layout of ['recommended', 'canvas']) {
      await appearanceTools(true)
      await frame.getByLabel('布局', { exact: true }).selectOption(layout)
      await frame.locator(layout === 'canvas' ? '.layout-canvas' : '.layout-recommended').waitFor()
      const actual = await frame.locator('body').evaluate(el => ({
        design: el.dataset.design, layout: el.dataset.layout,
        bg: getComputedStyle(el).getPropertyValue('--bg').trim(),
        width: el.clientWidth, contentWidth: el.scrollWidth,
      }))
      assert.equal(actual.design, design)
      assert.equal(actual.layout, layout)
      assert.ok(actual.contentWidth <= actual.width + 1)
      combinations.push(actual)
      await appearanceTools(false)
      await page.screenshot({ path: join(screenshots, `${design}-${layout}.png`) })
    }
  }
  await appearanceTools(true)
  await frame.getByLabel('布局', { exact: true }).selectOption('recommended')
  await appearanceTools(false)
  await frame.getByRole('button', { name: '查看详情', exact: true }).click()
  for (const name of ['办理概况', '成果核验', '办旨进程', '办旨总账']) {
    await frame.getByRole('tab', { name, exact: true }).click()
    assert.equal(await frame.getByRole('tab', { name, exact: true }).getAttribute('aria-selected'), 'true')
  }
  assert.ok(await frame.locator('.ledger-entry').count())
  await frame.getByRole('tab', { name: '办理概况', exact: true }).click()
  await frame.locator('.task-detail-panel [data-action="node"]').first().click()
  for (const name of ['奉行上下文', '回奏与成果', '诏奏原文', '办理经过']) {
    await frame.getByRole('tab', { name, exact: true }).click()
    assert.equal(await frame.getByRole('tab', { name, exact: true }).getAttribute('aria-selected'), 'true')
  }
  await frame.getByRole('button', { name: '返回完整奏卷', exact: true }).click()
  const downloadEvent = page.waitForEvent('download')
  await frame.getByRole('button', { name: '导出旨意档案', exact: true }).click()
  const download = await downloadEvent
  const downloadPath = await download.path()
  assert.ok(downloadPath)
  const exported = JSON.parse(await readFile(downloadPath, 'utf8'))
  assert.equal(exported.format, 'onenpc.v3')
  assert.ok(exported.events.length)
  await frame.getByRole('button', { name: '关闭旨意详情', exact: true }).click()
  for (const [nav, route] of [['文武百官', 'roles'], ['起居注', 'audit']]) {
    await frame.getByRole('link', { name: nav, exact: true }).click()
    await frame.locator(`[data-nav="${route}"][aria-current="page"]`).waitFor()
    assert.equal(await frame.getByRole('link', { name: nav, exact: true }).getAttribute('aria-current'), 'page')
  }
  await frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
  await frame.locator('.overlay-detail .settings-detail-panel').waitFor()
  assert.equal(await frame.locator('[data-nav="audit"]').getAttribute('aria-current'), 'page')
  assert.equal(await frame.locator('#settings-cwd').getAttribute('readonly'), '')
  assert.equal(await frame.getByRole('tab', { name: '工作目录', exact: true }).getAttribute('aria-selected'), 'true')
  await frame.getByRole('tab', { name: '执行与授权', exact: true }).click()
  assert.equal(await frame.locator('[data-settings-section="workspace"]').isVisible(), false)
  assert.equal(await frame.locator('[data-settings-section="execution"]').isVisible(), true)
  await frame.getByRole('button', { name: '关闭朝廷设置', exact: true }).click()
  assert.equal(await frame.getByRole('button', { name: '朝廷设置', exact: true }).evaluate(el => el === document.activeElement), true)
  await frame.locator('[data-nav="tasks"]').click()
  await frame.locator('body[data-view="board"]').waitFor()
  await frame.getByRole('button', { name: '下旨', exact: true }).click()
  const project = frame.locator('#new-project')
  const projects = await project.locator('option').evaluateAll(nodes => nodes
    .filter((n): n is HTMLOptionElement => n instanceof HTMLOptionElement && !!n.value)
    .map(n => ({ id: n.value, name: n.textContent })))
  assert.ok(projects.length)
  await project.selectOption(projects[0].id)
  const selectedDirectory = await frame.locator('#new-cwd').inputValue()
  assert.ok(selectedDirectory)
  const intention = `界面验收-${Date.now()}：回答一加一等于几`
  await frame.locator('#requirement').fill(intention)
  await frame.getByRole('button', { name: '颁旨开办', exact: true }).click()
  await frame.locator('#new-form').waitFor({ state: 'hidden' })
  await frame.locator('[data-nav="tasks"]').click()
  await frame.locator('body[data-view="board"]').waitFor()
  await frame.getByRole('textbox', { name: '检索旨意', exact: true }).fill(intention)
  await frame.locator('.rec-row').filter({ hasNotText: '界面验收' }).first().waitFor({ state: 'hidden' })
  await frame.locator('.rec-row').filter({ hasText: intention }).first().waitFor()
  assert.ok((await frame.locator('.rec-row').allTextContents()).every(text => text.includes('界面验收')))
  await frame.getByRole('button', { name: '查看详情', exact: true }).click()
  const projectExportEvent = page.waitForEvent('download')
  await frame.getByRole('button', { name: '导出旨意档案', exact: true }).click()
  const projectExportPath = await (await projectExportEvent).path()
  assert.ok(projectExportPath)
  const projectExport = JSON.parse(await readFile(projectExportPath, 'utf8'))
  assert.equal(projectExport.task.cwd, selectedDirectory)
  assert.equal(projectExport.task.text, intention)
  await frame.getByRole('button', { name: '关闭旨意详情', exact: true }).click()
  // 窄屏检查使用宿主的收起导航按钮。
  await page.getByRole('button', { name: '收起侧边栏', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  const narrow: { design: string; layout: string; width: number; contentWidth: number }[] = []
  for (const design of ['paper', 'celadon', 'inkstone']) {
    await appearanceTools(true)
    await frame.getByLabel('主题', { exact: true }).selectOption(design)
    for (const layout of ['recommended', 'canvas']) {
      await appearanceTools(true)
      await frame.getByLabel('布局', { exact: true }).selectOption(layout)
      await frame.locator(layout === 'canvas' ? '.layout-canvas' : '.layout-recommended').waitFor()
      const size = await frame.locator('body').evaluate(el => ({ width: el.clientWidth, contentWidth: el.scrollWidth }))
      assert.ok(size.contentWidth <= size.width + 1, JSON.stringify({ design, layout, ...size }))
      narrow.push({ design, layout, ...size })
      await appearanceTools(false)
      await page.screenshot({ path: join(screenshots, `${design}-${layout}-narrow.png`) })
    }
  }
  await appearanceTools(false)
  await appearanceTools(true)
  await frame.locator('#appearance-theme-choice').selectOption('light')
  await frame.locator('body[data-theme="light"]').waitFor()
  await frame.locator('#appearance-theme-choice').selectOption('dark')
  await frame.locator('body[data-theme="dark"]').waitFor()
  await appearanceTools(false)
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh-supernpc-ui-appearance-v1') ?? 'null'))
  assert.deepEqual(saved, { design: 'inkstone', layout: 'canvas', theme: 'dark' })
  await frame.locator('#view').hover()
  await page.mouse.wheel(0, 320)
  const pluginFrame = page.frames().find(item => item.parentFrame() === page.mainFrame())
  assert.ok(pluginFrame)
  await pluginFrame.waitForFunction(() => {
    const button = document.querySelector('[data-action="task-detail"]')
    const rect = button?.getBoundingClientRect()
    return rect && rect.top >= 0 && rect.bottom <= innerHeight
  })
  await frame.getByRole('button', { name: '查看详情', exact: true }).click()
  await frame.getByRole('tab', { name: '办旨总账', exact: true }).click()
  await page.screenshot({ path: join(screenshots, 'dossier-narrow.png') })
  await frame.getByRole('button', { name: '关闭旨意详情', exact: true }).click()
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ combinations, narrow, dossierTabs: 4, nodeTabs: 4, realExport: true, realIntake: true, projectSelection: true, appearanceSaved: saved, errors }))
} catch (error) {
  console.log(JSON.stringify({ dialogs: await page.getByRole('dialog').allTextContents(), errors }))
  const current = page.frameLocator('iframe[title="三省六部"]')
  console.log(JSON.stringify({ form: await current.locator('#new-form').evaluateAll(forms => forms
    .filter((form): form is HTMLFormElement => form instanceof HTMLFormElement).map(form => ({
    valid: form.checkValidity(), text: form.innerText, controls: [...form.elements].filter((e): e is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement =>
      e instanceof HTMLInputElement || e instanceof HTMLSelectElement || e instanceof HTMLTextAreaElement || e instanceof HTMLButtonElement
    ).map(e => ({ name: e.name, type: e.type, value: e.value, disabled: e.disabled })),
  }))) }))
  console.log(JSON.stringify({ overlay: await current.locator('#overlay-root').innerText(),
    tabs: await current.getByRole('tab').allTextContents(), alerts: await current.locator('[role="alert"]').allTextContents() }))
  await page.screenshot({ path: join(screenshots, 'error.png') })
  throw error
} finally { await browser.close() }
