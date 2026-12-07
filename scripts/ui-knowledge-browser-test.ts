import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'
import { Store } from '../src/store.ts'
import { uiHarness } from './ui-test-harness.ts'

// Chrome → 正式渲染器 → 官方命令 → 真实临时 SQLite。
// 宿主服务替身不具备模型执行能力，专审必须明确拒绝。
test('经验簿候选保存、分页读取、检索与缺能力专审拒绝，失败保留草稿', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'npc-knowledge-ui-'))
  const seed = new Store(directory)
  let task = seed.intake({ source: 'browser:knowledge', sessionId: 's1', text: 'SQLite 版本并发核查' })
  task = seed.save({ ...task, status: 'stopped', negative: [{ round: 1, at: task.createdAt, reason: '缺少版本条件' }] }, 'rejected')
  seed.close()
  type Handler = (input: any) => Promise<{ kind: string; text: string }>
  const handlers = new Map<string, Handler>()
  let dispose: (() => Promise<void>) | undefined
  const ctx = {
    commands: { register: (spec: { name: string; handler: Handler }) => handlers.set(spec.name, spec.handler) },
    on() {}, effect: (factory: () => () => Promise<void>) => { dispose = factory() },
    logger: () => ({ error() {} }),
    llm: { listProviders: () => [] },
  }
  apply(ctx as unknown as Context, { dataDir: directory })
  const invoke = async (name: string, rawInput: string, sessionId = 's1') => {
    const result = await handlers.get(name)!({ agent: { id: sessionId, session: { header: {} },
      model: { current: () => null } }, rawInput })
    if (result.kind !== 'success') throw new Error(result.text)
    return JSON.parse(result.text)
  }
  let h: Awaited<ReturnType<typeof uiHarness>> | undefined
  try {
    h = await uiHarness({ knowledge: async p => invoke('npc-knowledge',
      `${p.action} ${p.candidateId ?? p.taskId} ${JSON.stringify(p.options ?? {})}`) })
    const browser = h
    const projected = await invoke('npc-board', `detail ${task.id}`)
    const context = await invoke('npc-board', 'context')
    await browser.page.evaluate(({ projected, context }) => {
      const w = window as any
      w.fixture.tasks = [projected]
      w.fixture.settings = context.settings
    }, { projected, context })
    await browser.refresh()
    await browser.route(`task/${task.id}`, '.rec-full')
    // 经验不再作为常规办旨按钮；此处只检查保留的官方协议表单。
    const openKnowledge = () => browser.frame.evaluate(id => {
      const button = document.createElement('button')
      button.dataset.action = 'knowledge'
      button.dataset.id = id
      document.body.append(button)
      button.click()
      button.remove()
    }, task.id)
    assert.equal(await browser.frame.locator('.rec-full [data-action="knowledge"]').count(), 0)
    await browser.frame.locator('[data-action="new"]').first().click()
    await browser.frame.locator('.intake-modal').waitFor()
    await browser.frame.evaluate(() => {
      const w = window as any
      const original = w.NPCAPI.detail
      w.detailFinished = false
      w.detailStarted = false
      w.NPCAPI.detail = async (...args: any[]) => {
        w.detailStarted = true
        await new Promise(r => { w.releaseDetail = r })
        const value = await original(...args)
        w.detailFinished = true
        w.NPCAPI.detail = original
        return value
      }
    })
    await openKnowledge()
    await browser.frame.waitForFunction(() => (window as any).detailStarted)
    await browser.frame.locator('#requirement').focus()
    await browser.page.keyboard.press('Escape')
    await browser.frame.locator('.intake-modal').waitFor({ state: 'detached' })
    await browser.frame.evaluate(() => (window as any).releaseDetail())
    await browser.frame.waitForFunction(() => (window as any).detailFinished)
    assert.equal(await browser.frame.locator('.knowledge-content').count(), 0, '关闭后迟到详情不能重开经验弹窗')
    await openKnowledge()
    await browser.frame.locator('.knowledge-content').getByText('本旨暂无经验候选。', { exact: true }).waitFor()
    await browser.frame.locator('.knowledge-content summary').getByText('提出经验候选', { exact: true }).click()
    const form = browser.frame.locator('#knowledge-form')
    assert.equal(await form.locator('[maxlength]').count(), 0)
    const solution = '增加版本条件；'.repeat(4000)
    for (const [key, value] of Object.entries({
      scenario: 'SQLite 版本并发', failure: '旧快照覆盖', cause: '缺少版本条件',
      solution, conditions: 'SQLite 版本写入', keywords: 'SQLite,版本',
    })) await form.locator(`[name="${key}"]`).fill(value)
    await form.locator('button[type="submit"]').click()
    await browser.frame.locator('#knowledge-status').getByText('候选已保存', { exact: false }).waitFor()
    const page = await invoke('npc-knowledge', `list ${task.id}`)
    assert.equal(page.items.length, 1)
    const candidate = page.items[0]
    assert.equal(candidate.source.taskId, task.id)
    assert.equal(candidate.status, 'pending')
    assert.equal(candidate.solution, solution)
    assert.equal(candidate.canApprove, false)
    await assert.rejects(invoke('npc-knowledge', `get ${candidate.id}`, 'foreign'), /无权/)
    await assert.rejects(invoke('npc-knowledge', `approve ${candidate.id}`), /批准授权/)
    await browser.frame.locator('[data-kind="get"]').click()
    await browser.frame.locator('#knowledge-status').getByText('已据持久记录重查。', { exact: true }).waitFor()
    await browser.frame.locator('[data-kind="review"]').click()
    await browser.frame.locator('#knowledge-error').getByText('Error', { exact: false }).waitFor()
    assert.equal((await invoke('npc-knowledge', `get ${candidate.id}`)).status, 'pending')
    await browser.frame.locator('[data-kind="search"]').click()
    await browser.frame.locator('.knowledge-results').getByText('适用经验 · 无命中').waitFor()
    assert.equal((await invoke('npc-knowledge', `search ${task.id}`)).status, 'no-hit')
    await browser.page.screenshot({ path: join(tmpdir(), 'npc-legacy-knowledge-desktop.png') })
    await browser.frame.locator('.knowledge-content summary').getByText('提出经验候选', { exact: true }).click()
    await form.locator('[name="scenario"]').fill('保留草稿')
    await browser.frame.locator('[data-kind="list"]').click()
    await browser.frame.locator('#knowledge-status').getByText('已据持久记录重查。', { exact: true }).waitFor()
    assert.equal(await form.locator('[name="scenario"]').inputValue(), '保留草稿')
    for (const [key, value] of Object.entries({ failure: '未填关键词', cause: '条件不明', solution: '待查',
      conditions: '保留草稿', keywords: '不适用' })) await form.locator(`[name="${key}"]`).fill(value)
    await form.locator('button[type="submit"]').click()
    await browser.frame.locator('#knowledge-error').getByText('Error', { exact: false }).waitFor()
    assert.equal(await form.locator('[name="scenario"]').inputValue(), '保留草稿')
    assert.equal(await form.locator('button[type="submit"]').isDisabled(), false)
    await browser.page.setViewportSize({ width: 390, height: 844 })
    assert.ok(await browser.frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await form.locator('button[type="submit"]').scrollIntoViewIfNeeded()
    const submit = await form.locator('button[type="submit"]').boundingBox()
    assert.ok(submit && submit.y >= 0 && submit.y + submit.height <= 844)
    await browser.page.screenshot({ path: join(tmpdir(), 'npc-legacy-knowledge-mobile.png') })
    await browser.page.keyboard.press('Escape')
    await browser.frame.locator('.knowledge-content').waitFor({ state: 'detached' })
    await browser.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
    await browser.frame.getByRole('tab', { name: '运行说明', exact: true }).click()
    await browser.frame.locator('.settings-info:has([data-settings-info="execution"]) > summary').click()
    await browser.frame.locator('[data-action="refresh-capabilities"]').click()
    await browser.frame.locator('[data-action="refresh-capabilities"]:not(:disabled)').waitFor()
    assert.equal(await browser.frame.getByRole('tab', { name: '运行说明', exact: true }).getAttribute('aria-selected'), 'true')
    assert.deepEqual(browser.errors, [])
  } finally {
    await h?.close()
    await dispose?.()
    rmSync(directory, { recursive: true, force: true })
  }
})
