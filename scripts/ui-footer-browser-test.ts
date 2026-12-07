import test from 'node:test'
import assert from 'node:assert/strict'
import { uiHarness } from './ui-test-harness.ts'

test('正式下旨紧凑布局复用三主题，项目目录与完整参数保持宿主合同', async () => {
  const h = await uiHarness()
  try {
    const directory = '/tmp/项目 & 资料/' + '完整目录'.repeat(30)
    await h.page.evaluate(directory => {
      const w = window as any
      w.fixture.projects[1] = { id: 'p2', name: '长项目'.repeat(30), path: directory }
      w.failures.create = '测试拒绝，保留项目与原旨'
    }, directory)
    await h.refresh()
    for (const design of ['paper', 'celadon', 'inkstone']) {
      await h.frame.evaluate(design => {
        document.body.dataset.design = design
        document.body.dataset.theme = design === 'inkstone' ? 'dark' : 'light'
      }, design)
      for (const [width, height] of [[1440, 960], [390, 844], [320, 568], [900, 420]]) {
        await h.page.setViewportSize({ width, height })
        await h.frame.locator('[data-action="new"]').first().click()
        const modal = h.frame.locator('.intake-modal')
        assert.equal(await modal.locator('#new-project').inputValue(), 'p1')
        assert.equal(await modal.getByLabel('项目目录', { exact: true }).inputValue(), '/tmp/ui-p23')
        assert.equal(await modal.locator('#new-cwd').evaluate(el => (el as HTMLInputElement).readOnly), true)
        assert.equal(await modal.locator('#intake-grade').inputValue(), '')
        assert.equal(await modal.locator('#entry-role').inputValue(), '中书令')
        assert.equal(await modal.locator('[name="scenario"], [name="mode"], .intake-demo').count(), 0)
        await modal.locator('#new-project').selectOption('p2')
        assert.equal(await modal.locator('#new-cwd').inputValue(), directory)
        await modal.locator('#new-cwd').focus()
        await modal.locator('#new-cwd').press('ControlOrMeta+A')
        assert.equal(await modal.locator('#new-cwd').evaluate(el => (el as HTMLInputElement).selectionEnd), directory.length)
        await modal.locator('#requirement').fill('落实正式下旨，核验长目录与提交参数')
        assert.equal(await modal.locator('#requirement-count').count(), 1)
        assert.equal(await modal.locator('#requirement-count').textContent(), '17 字')
        assert.equal(await modal.locator('.intake-label-line #requirement-count').count(), 1)
        await modal.locator('#entry-role').selectOption('工部尚书')
        await modal.locator('#intake-grade').selectOption('M')
        assert.equal(await modal.getByText('品级与办理规则', { exact: true }).count(), 0)
        assert.equal(await modal.locator('#intake-grade-help').count(), 0)
        assert.equal(await modal.locator('#intake-grade').evaluate(el =>
          (el.getAttribute('aria-describedby') ?? '').split(/\s+/).every(id => !id || Boolean(document.getElementById(id)))), true)
        await modal.evaluate(el => el.getAnimations({ subtree: true }).forEach(animation => animation.finish()))
        const bounds = await modal.evaluate(el => {
          const rect = (s: string) => { const r = el.querySelector(s)!.getBoundingClientRect(); return { x: r.x, right: r.right, y: r.y, bottom: r.bottom, height: r.height } }
          return { width: el.clientWidth, scrollWidth: el.scrollWidth, path: rect('#new-cwd'),
            role: rect('#entry-role'), grade: rect('#intake-grade'), close: rect('[data-action="close"]'), submit: rect('[type="submit"]') }
        })
        assert.ok(bounds.scrollWidth <= bounds.width, JSON.stringify(bounds))
        assert.equal(bounds.path.height, 32)
        assert.equal(bounds.role.y === bounds.grade.y, width > 360)
        assert.ok(bounds.close.y >= 0 && bounds.submit.bottom <= height)
        if (design === 'inkstone' && [1440, 390].includes(width)) {
          await h.page.screenshot({ path: `/tmp/npc-intake-production-${width}.png`, animations: 'disabled', timeout: 15000 })
        }
        await modal.locator('[type="submit"]').click()
        await modal.locator('#form-error').getByText('测试拒绝，保留项目与原旨').waitFor()
        const call = await h.page.evaluate(() => (window as any).messages.findLast((m: any) => m.action === 'create'))
        assert.deepEqual(call.payload, { text: '落实正式下旨，核验长目录与提交参数', role: '工部尚书', projectId: 'p2', requestedGrade: 'M' })
        assert.equal(await modal.locator('#new-project').inputValue(), 'p2')
        assert.equal(await modal.locator('#new-cwd').inputValue(), directory)
        assert.equal(await modal.locator('#entry-role').inputValue(), '工部尚书')
        assert.equal(await modal.locator('#intake-grade').inputValue(), 'M')
        assert.equal(await modal.locator('[type="submit"]').isEnabled(), true)
        await modal.locator('[type="submit"]').press('Escape')
        await modal.waitFor({ state: 'hidden' })
      }
    }
    await h.page.evaluate(() => { (window as any).fixture.projects = [] })
    await h.refresh()
    await h.frame.locator('[data-action="new"]').first().click()
    const modal = h.frame.locator('.intake-modal')
    assert.equal(await modal.locator('[type="submit"]').isDisabled(), true)
    assert.equal(await modal.locator('#new-project').inputValue(), '')
    assert.equal(await modal.locator('#new-cwd').inputValue(), '')
    await modal.getByText('暂无项目，请先在宿主添加工作区。').waitFor()
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

test('下旨固定标题和主操作，正文滚动、错误定位及失败草稿不丢失', async () => {
  const h = await uiHarness()
  try {
    for (const [width, height] of [[1440, 960], [390, 844], [320, 568], [900, 420]]) {
      await h.page.setViewportSize({ width, height })
      await h.frame.locator('[data-action="new"]').first().click()
      const modal = h.frame.locator('.intake-modal')
      const body = modal.locator('.form-body')
      await modal.locator('#requirement').fill('保留原旨与自定义品级')
      await modal.locator('#intake-grade').selectOption('M')
      await modal.evaluate(el => el.getAnimations({ subtree: true }).forEach(animation => animation.finish()))
      const before = await modal.evaluate(el => {
        const rect = (s: string) => { const r = el.querySelector(s)!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom } }
        return { close: rect('.modal-heading [data-action="close"]'), submit: rect('button[type="submit"]') }
      })
      await body.evaluate(el => { el.scrollTop = el.scrollHeight })
      const after = await modal.evaluate(el => {
        const rect = (s: string) => { const r = el.querySelector(s)!.getBoundingClientRect(); return { top: r.top, bottom: r.bottom } }
        return { close: rect('.modal-heading [data-action="close"]'), submit: rect('button[type="submit"]') }
      })
      assert.deepEqual(after, before)
      assert.ok(before.close.top >= 0 && before.submit.bottom <= height)
      assert.equal(await modal.evaluate(el => el.scrollTop), 0)
      assert.equal(await modal.locator('.modal-footer [data-action^="close"]').count(), 0)
      await modal.locator('.modal-heading [data-action="close"]').click()
      await modal.waitFor({ state: 'hidden' })
    }
    await h.page.setViewportSize({ width: 390, height: 844 })
    await h.frame.locator('[data-action="new"]').first().click()
    const modal = h.frame.locator('.intake-modal')
    await modal.locator('button[type="submit"]').click()
    assert.equal(await modal.locator('#requirement').getAttribute('aria-invalid'), 'true')
    assert.equal(await modal.locator('#requirement').evaluate(el => el === document.activeElement), true)
    await modal.locator('#requirement').fill('失败后保留这道旨意')
    await modal.locator('#intake-grade').selectOption('L')
    await h.page.evaluate(() => { const w = window as any; w.failures.create = '测试权限不足'; w.delays.create = 200 })
    await modal.locator('button[type="submit"]').click()
    await modal.locator('#form-error').getByText('测试权限不足', { exact: false }).waitFor()
    assert.equal(await modal.locator('#requirement').inputValue(), '失败后保留这道旨意')
    assert.equal(await modal.locator('#intake-grade').inputValue(), 'L')
    assert.equal(await modal.locator('button[type="submit"]').isEnabled(), true)
    const error = await modal.locator('#form-error').boundingBox()
    const body = await modal.locator('.form-body').boundingBox()
    assert.ok(error && body && error.y >= body.y && error.y + error.height <= body.y + body.height + 1)
    const call = await h.page.evaluate(() => (window as any).messages.findLast((m: any) => m.action === 'create'))
    assert.equal(call.payload.requestedGrade, 'L')
    await modal.locator('button[type="submit"]').press('Escape')
    await modal.waitFor({ state: 'hidden' })
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

test('详情底栏直接撤旨，弹窗底部无关闭返回，顶部和键盘导航仍可用', async () => {
  const h = await uiHarness()
  try {
    const id = await h.page.evaluate(() => (window as any).fixture.tasks.find((t: any) => !['delivered', 'canceled'].includes(t.status)).id)
    await h.route('tasks', '.rec-brief')
    await h.frame.locator(`[data-action="board-focus"][data-id="${id}"]`).click()
    await h.frame.locator('[data-action="task-detail"]').first().click()
    const panel = h.frame.locator('.task-detail-panel')
    const footer = panel.locator('.drawer-footer')
    assert.equal(await footer.locator('[data-action="cancel"]').count(), 1)
    assert.equal(await footer.locator('details, [data-action^="close"]').count(), 0)
    for (const width of [1440, 800, 390]) {
      await h.page.setViewportSize({ width, height: 960 })
      await h.frame.waitForFunction(width => innerWidth === width, width)
      await h.page.screenshot({ path: `/tmp/npc-footer-${width}.png`, animations: 'disabled', timeout: 15000 })
      const cancel = await footer.locator('[data-action="cancel"]').boundingBox()
      assert.ok(cancel && cancel.x >= 0 && cancel.x + cancel.width <= width + 1 && cancel.y + cancel.height <= 960, `${width}px 撤旨位置：${JSON.stringify(cancel)}`)
      assert.ok(await h.frame.evaluate(() => document.body.scrollWidth <= innerWidth + 1))
    }
    await h.page.setViewportSize({ width: 1440, height: 960 })
    await footer.locator('[data-action="cancel"]').click()
    assert.equal(await h.frame.locator('.modal-footer [data-action^="close"]').count(), 0)
    assert.equal(await h.frame.locator('.modal-footer [data-action="confirm-cancel"]').count(), 1)
    await h.frame.locator('.modal-heading [data-action="close"]').click()
    await panel.waitFor()
    await h.frame.locator('#task-detail-content [data-action="node"]').first().click()
    assert.equal(await h.frame.locator('.node-detail-panel .drawer-footer [data-action^="close"]').count(), 0)
    await h.frame.locator('.node-detail-panel .drawer-heading [data-action="close"]').click()
    await panel.waitFor()
    await h.frame.locator('.task-detail-panel .drawer-heading [data-action="close"]').press('Escape')
    assert.equal(await h.frame.locator('[role="dialog"]').count(), 0)
    await h.frame.locator('[data-action="new"]').first().click()
    assert.equal(await h.frame.locator('#new-form .modal-footer [data-action^="close"]').count(), 0)
    assert.equal(await h.frame.locator('#new-form .modal-footer button[type="submit"]').count(), 1)
    await h.frame.locator('.modal-heading [data-action="close"]').click()
    await h.frame.locator('[data-action="task-detail"]').first().click()
    await h.page.evaluate(id => {
      const t = (window as any).fixture.tasks.find((t: any) => t.id === id)
      t.status = 'canceled'
      t.revision = (t.revision ?? 1) + 1
    }, id)
    await h.refresh()
    assert.equal(await footer.locator('[data-action="cancel"]').count(), 0)
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})
