import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { uiHarness } from './ui-test-harness.ts'

const { page, frame, refresh, route, errors, close } = await uiHarness()
const failures: string[] = []
let passed = 0
async function check(name: string, run: () => Promise<void>) {
  try { await run(); passed++; console.log(`通过：${name}`) }
  catch (error) { failures.push(`${name}：${error}`); console.error(error instanceof Error ? error.stack : error) }
}
try {
  await check('L05：窄屏设置深链接打开详情样式弹窗并保留业务页', async () => {
    await page.setViewportSize({ width: 320, height: 568 })
    await route('settings', '.settings-page')
    const bounds = await frame.locator('[data-action="settings-open"]').boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320)
    assert.equal(await frame.locator('.overlay-detail .settings-detail-panel').count(), 1)
    assert.equal(await frame.locator('.app').evaluate(el => (el as HTMLElement).inert), true)
    assert.equal(await frame.evaluate(() => location.hash), '#tasks')
    await frame.getByRole('button', { name: '关闭朝廷设置', exact: true }).click()
    await frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
    assert.equal(await frame.locator('.settings-detail-panel').count(), 1)
    await frame.getByRole('tab', { name: '办旨成效', exact: true }).click()
    await frame.locator('#metrics-from').fill('2026-11-24T09:00')
    await frame.getByRole('tab', { name: '工作目录', exact: true }).click()
    assert.equal(await frame.locator('[data-settings-section="metrics"]').isVisible(), false)
    await frame.getByRole('tab', { name: '朝报源', exact: true }).click()
    await frame.evaluate(() => window.dispatchEvent(new Event('npc-data')))
    assert.equal(await frame.locator('#morning-sources').isVisible(), true)
    await frame.getByRole('tab', { name: '办旨成效', exact: true }).click()
    await frame.evaluate(() => window.dispatchEvent(new Event('npc-data')))
    assert.equal(await frame.locator('#metrics-from').inputValue(), '2026-11-24T09:00')
    assert.equal(await frame.locator('#morning-sources').isVisible(), false)
    await frame.locator('#metrics-from').press('Escape')
    assert.equal(await frame.getByRole('button', { name: '朝廷设置', exact: true }).evaluate(el => el === document.activeElement), true)
    await page.setViewportSize({ width: 1440, height: 960 })
    await route('tasks', '#task-search')
  })
  await check('I06/I07：下旨字段错误定位、计数、背景 inert 与焦点约束', async () => {
    await frame.locator('[data-action="new"]').first().click()
    await frame.locator('#new-form button[type="submit"]').click()
    assert.equal(await frame.locator('#requirement').getAttribute('aria-invalid'), 'true')
    assert.equal(await frame.locator('#requirement').evaluate(el => el === document.activeElement), true)
    assert.equal(await frame.locator('.app').evaluate(el => (el as HTMLElement).inert), true)
    await frame.locator('#requirement').fill('保留草稿')
    assert.equal(await frame.locator('#requirement-count').textContent(), '4 字')
    await frame.evaluate(() => (document.querySelector('.brand') as HTMLElement).focus())
    assert.equal(await frame.evaluate(() => !!document.activeElement?.closest('#overlay-root')), true)
    await frame.locator('#overlay-root [data-action="close"]').first().click()
    assert.equal(await frame.locator('.app').evaluate(el => (el as HTMLElement).inert), false)
  })
  await check('I08：新通知清除旧计时器，关键错误保留且可关闭', async () => {
    await frame.evaluate(() => {
      const w = window as any
      w.NPCShared.toast('朝议已保存')
      w.NPCShared.toast('朝报读取失败', { error: true })
    })
    await frame.waitForTimeout(3700)
    assert.equal(await frame.locator('#toast').isVisible(), true)
    assert.ok((await frame.locator('#toast').textContent())?.includes('朝报读取失败'))
    await frame.locator('#toast button').click()
    assert.equal(await frame.locator('#toast').isVisible(), false)
  })
  await check('I04：等待有可见状态，失败可复查，操作恢复', async () => {
    await page.evaluate(() => {
      const w = window as any
      w.delays['task-action'] = 500
      w.failures['task-action'] = '宿主断连'
    })
    await frame.locator('[data-action="task-detail"]').first().click()
    await frame.locator('.task-detail-panel [data-action="archive"]').click()
    await frame.locator('#operation-status:not([hidden])').waitFor()
    assert.ok((await frame.locator('#operation-status').textContent())?.includes('正在'))
    await frame.locator('#operation-status').waitFor({ state: 'hidden' })
    assert.ok((await frame.locator('#toast').textContent())?.includes('请查阅当前台账'))
    assert.equal(await frame.locator('.task-detail-panel [data-action="archive"]').isEnabled(), true)
    await frame.locator('.task-detail-panel [data-action="close"]').first().click()
    await page.evaluate(() => { const w = window as any; delete w.delays['task-action']; delete w.failures['task-action'] })
  })
  await check('I09：成果和历史展开、代码水平位置在刷新后保持', async () => {
    // 先准备长正文与旧版档案，再操作展开状态，避免夹具准备本身触发换版。
    await page.evaluate(() => {
      const t = (window as any).fixture.tasks.find((t: any) => t.id === 'TASK-024')
      const n = t.rounds.at(-1).nodes.find((n: any) => n.role === '工部尚书' && n.artifacts.length)
      n.artifacts[0].content = `+    ${'long/path/中文'.repeat(160)}`
      n.history = [{ version: 'v-old', input: '旧版输入', output: '旧版输出' }]
      const attempt = n.attempts.find((a: any) => a.id === n.latestAttempt)
      if (attempt) {
        attempt.artifacts = structuredClone(n.artifacts)
        attempt.history = structuredClone(n.history)
      }
      t.revision = (t.revision ?? 1) + 1
    })
    await refresh()
    await route('tasks', '#task-search')
    await frame.locator('[data-action="board-focus"][data-id="TASK-024"]').click()
    await frame.locator('[data-action="task-detail"][data-id="TASK-024"]').first().click()
    await frame.locator('#task-tab-flow').click()
    await frame.locator('.task-detail-panel [data-action="node"]').filter({ hasText: '工部' }).first().click()
    await frame.locator('#node-tab-evidence').click()
    const artifacts = frame.locator('.node-detail-panel details.artifact')
    await artifacts.first().evaluate(el => { (el as HTMLDetailsElement).open = false })
    const count = await artifacts.count()
    assert.ok(count > 0)
    await refresh()
    assert.equal(await artifacts.first().evaluate(el => (el as HTMLDetailsElement).open), false)
    await artifacts.first().evaluate(el => { (el as HTMLDetailsElement).open = true })
    await refresh()
    await frame.locator('.node-detail-panel').getByText('旧版 v-old', { exact: false }).first().waitFor()
    const pre = artifacts.first().locator('pre')
    await pre.evaluate(el => { el.scrollLeft = 250 })
    assert.ok(await pre.evaluate(el => el.scrollLeft) > 0)
    const history = artifacts.filter({ hasText: '旧版 v-old' })
    await history.evaluate(el => { (el as HTMLDetailsElement).open = true })
    await refresh()
    assert.equal(await artifacts.first().evaluate(el => (el as HTMLDetailsElement).open), true)
    assert.ok(await pre.evaluate(el => el.scrollLeft) >= 250)
    assert.equal(await history.evaluate(el => (el as HTMLDetailsElement).open), true)
    await frame.locator('.node-detail-panel [data-action="close"]').first().click()
    await frame.locator('.task-detail-panel [data-action="close"]').first().click()
  })
  await check('I09：奏卷换版后保留未变成果的展开与水平位置', async () => {
    await frame.locator('[data-action="task-detail"][data-id="TASK-024"]').first().click()
    await frame.locator('#task-tab-flow').click()
    await frame.locator('.task-detail-panel [data-action="node"]').filter({ hasText: '工部' }).first().click()
    await frame.locator('#node-tab-evidence').click()
    try {
      const artifact = frame.locator('.node-detail-panel details.artifact').first()
      await artifact.evaluate(el => { (el as HTMLDetailsElement).open = false })
      await refresh()
      await artifact.evaluate(el => {
        ;(el as HTMLDetailsElement).open = true
        el.querySelector('pre')!.scrollLeft = 250
      })
      await page.evaluate(() => { (window as any).fixture.tasks.find((t: any) => t.id === 'TASK-024').revision++ })
      await refresh()
      await frame.locator('.node-detail-panel').getByText('旧版 v-old', { exact: false }).first().waitFor()
      assert.equal(await artifact.evaluate(el => (el as HTMLDetailsElement).open), true, '换版加载占位不能清除展开状态')
      assert.ok(await artifact.locator('pre').evaluate(el => el.scrollLeft) >= 250, '未变成果保留水平位置')
    } finally {
      await frame.locator('.node-detail-panel [data-action="close"]').first().click()
      await frame.locator('.task-detail-panel [data-action="close"]').first().click()
    }
  })
  await check('I02/C03/C04/U02：百旨检索完整原文、项目筛选与分批，输入 DOM 稳定', async () => {
    await page.evaluate(() => {
      const w = window as any
      const base = w.fixture.tasks.find((t: any) => t.id === 'TASK-024')
      w.originalTasks = w.fixture.tasks
      w.fixture.tasks = Array.from({ length: 120 }, (_, i) => ({
        ...structuredClone(base), id: `T-${i}`, title: `旨意 ${i}`, requirement: `${'原文'.repeat(40)}后半关键词${i}`,
        projectId: i % 2 ? 'p1' : 'p2', projectName: i % 2 ? '文档项目' : '工程项目', cwd: i % 2 ? '/tmp/ui-p23' : '/tmp/ui-other',
        status: 'delivered', createdAt: new Date(Date.UTC(2026, 10, 23, 0, i)).toISOString(),
      }))
    })
    await route('tasks', '#task-search')
    await refresh()
    assert.equal(await frame.locator('[data-action="board-focus"]').count(), 50)
    await frame.locator('[data-action="more-tasks"]').click()
    await frame.waitForFunction(() => document.querySelectorAll('[data-action="board-focus"]').length === 100)
    assert.equal(await frame.locator('[data-action="board-focus"]').count(), 100)
    const input = await frame.locator('#task-search').elementHandle()
    await input!.evaluate(el => (window as any).savedInput = el)
    await frame.locator('#task-search').fill('后半关键词119')
    await frame.waitForFunction(() => document.querySelectorAll('[data-action="board-focus"]').length === 1)
    assert.equal(await frame.locator('#task-search').evaluate(el => el === (window as any).savedInput), true)
    await frame.locator('#task-search').fill('')
    await frame.locator('#project-filter-trigger').click()
    await frame.locator('[data-project-all]').uncheck()
    await frame.locator('[data-project-option][value="p2"]').check()
    await frame.locator('#project-filter-search').press('Escape')
    await frame.waitForFunction(() => document.querySelectorAll('[data-action="board-focus"]').length === 50)
    assert.equal(await frame.locator('[data-action="board-focus"]').first().locator('.project-label').textContent(), '工程项目')
    await frame.locator('#task-search').fill('/tmp/ui-p23')
    await frame.waitForFunction(() => document.querySelectorAll('[data-action="board-focus"]').length === 0)
    await frame.locator('[data-action="clear-filter"]').click()
    await frame.locator('#task-search').evaluate(el => {
      ;(window as any).savedInput = el
      el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      ;(el as HTMLInputElement).value = '后半关键词119'
      el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
    })
    await refresh()
    assert.equal(await frame.locator('#task-search').evaluate(el => el === (window as any).savedInput), true)
    await frame.locator('#task-search').evaluate(el => {
      el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    await frame.waitForFunction(() => document.querySelectorAll('[data-action="board-focus"]').length === 1)
    await frame.locator('#task-search').fill('')
  })
  await check('C04：千条起居记录分批与按旨意、异常动作、UTC 日期筛选', async () => {
    await page.evaluate(() => {
      const w = window as any
      w.auditEvents = Array.from({ length: 1000 }, (_, i) => ({
        id: `event-${i}`, taskId: i % 2 ? 'T-1' : 'T-2', kind: i % 2 ? '封驳' : '交旨',
        detail: `实际记录 ${i}`, at: '2026-11-23T12:00:00Z', revision: 1,
      }))
      for (const id of ['T-1', 'T-2']) {
        const task = w.fixture.tasks.find((t: any) => t.id === id)
        task.revision = (task.revision ?? 1) + 1
      }
      // 本检查扩展独立桥夹具，不更改共享 harness；转发原消息会丢失 iframe 来源。
      const postMessage = window.postMessage.bind(window)
      window.postMessage = (async (message: any, targetOrigin?: string | WindowPostMessageOptions, transfer?: Transferable[]) => {
        const { channel, id, action, payload } = message || {}
        if (!id || !action) {
          if (typeof targetOrigin === 'string') postMessage(message, targetOrigin, transfer)
          else postMessage(message, targetOrigin)
          return
        }
        w.messages.push({ action, payload })
        if (w.delays[action]) await new Promise(resolve => setTimeout(resolve, w.delays[action]))
        const reply = (value: any) => (document.querySelector('iframe') as HTMLIFrameElement).contentWindow!
          .postMessage({ channel, id, value: structuredClone(value), error: w.failures[action] }, '*')
        if (!['detail', 'audit', 'export-task', 'export-audit'].includes(action)
          || (action !== 'export-audit' && !['T-1', 'T-2'].includes(payload.id))) {
          let value: any = true
          if (action === 'appearance') value = { design: 'paper', layout: 'recommended', theme: 'light' }
          if (['summaries', 'changes', 'more-tasks'].includes(action)) value = {
            tasks: w.fixture.tasks.map((task: any) => {
              const { rounds, raw, audit, delivery, acceptance, requirement, ...summary } = task
              return { ...summary, revision: task.revision ?? 1 }
            }),
            projects: w.fixture.projects, defaultProjectId: w.fixture.defaultProjectId, hasMore: false, storageWarning: '',
          }
          if (action === 'context') {
            const { court, morning, settings, projects, defaultProjectId, courtContext } = w.fixture
            value = { court, morning, settings, projects, defaultProjectId, courtContext }
          }
          if (action === 'court' || action === 'morning') value = w.responses[action] || { [action]: w.fixture[action] }
          if (action === 'detail') value = w.fixture.tasks.find((t: any) => t.id === payload.id)
          if (action === 'export-task') {
            const task = w.fixture.tasks.find((t: any) => t.id === payload.id)
            value = task?.raw ?? { format: 'onenpc.v3', task, events: task?.audit ?? [] }
          }
          reply(value)
          return
        }
        const events = w.auditEvents.filter((e: any) => e.taskId === payload?.id)
        const task = structuredClone(w.fixture.tasks.find((t: any) => t.id === payload?.id))
        const page = (offset: number) => ({
          items: events.slice(offset, offset + 100),
          hasMore: offset + 100 < events.length,
          nextCursor: offset + 100 < events.length ? `${payload.id}:${offset + 100}` : null,
        })
        const raw = { format: 'onenpc.v3', task: task?.raw?.task ?? { id: task?.id, status: task?.status }, events }
        let value: any
        if (action === 'detail') {
          const first = page(0)
          task.audit = first.items.map((e: any) => ({
            id: e.id, task: e.taskId, action: e.kind, actor: e.taskId === 'T-1' ? '刑部' : '中书令',
            detail: e.detail, timestamp: e.at, at: e.at, revision: e.revision,
          }))
          task.raw = { ...raw, events: first.items }
          task.auditPage = { hasMore: first.hasMore, nextCursor: first.nextCursor }
          value = task
        } else if (action === 'audit') {
          const [taskId, offset] = payload.cursor.split(':')
          if (taskId !== payload.id) throw new Error('测试审计游标归属不符')
          value = page(Number(offset))
        } else if (action === 'export-task') value = raw
        else value = w.auditEvents
        reply(value)
      }) as typeof window.postMessage
    })
    await refresh()
    // 全局台账仅聚合已加载审计；先通过正式界面查阅两份旨意的分页历史。
    for (const id of ['T-1', 'T-2']) {
      await route('tasks', '#task-search')
      await frame.locator('#task-search').fill(id)
      await frame.locator(`[data-action="board-focus"][data-id="${id}"]`).click()
      await frame.locator(`[data-action="task-detail"][data-id="${id}"]`).first().click()
      await frame.locator('#task-tab-history').click()
      for (let offset = 100; offset < 500; offset += 100) {
        await frame.locator('.task-detail-panel [data-action="load-audit"]').click()
        await frame.waitForFunction(({ id, total }) => {
          const task = (window as any).NPCAPI.read().tasks.find((t: any) => t.id === id)
          return !task.auditLoading && task.audit.length === total
        }, { id, total: offset + 100 }, { timeout: 5000 })
      }
      await frame.locator('.task-detail-panel [data-action="close"]').first().click()
    }
    await frame.locator('#task-search').fill('')
    await route('audit', '#audit-query')
    await refresh()
    assert.equal(await frame.locator('.audit-item').count(), 100)
    await frame.locator('[data-action="more-audit"]').click()
    await frame.waitForFunction(() => document.querySelectorAll('.audit-item').length === 200)
    assert.equal(await frame.locator('.audit-item').count(), 200)
    await frame.locator('#audit-query').fill('封驳')
    await frame.locator('#audit-date-trigger').click()
    for (let i = 0; i < 36 && !await frame.locator('[data-action="audit-date-day"][data-date="2026-11-23"]').count(); i++) {
      const first = await frame.locator('.audit-day[data-date]').first().getAttribute('data-date')
      await frame.locator(`[data-action="audit-date-nav"][data-value="${first && first < '2026-11-23' ? 1 : -1}"]`).click()
    }
    await frame.locator('[data-action="audit-date-day"][data-date="2026-11-23"]').click()
    await frame.locator('[data-action="audit-date-day"][data-date="2026-11-23"]').click()
    await frame.waitForFunction(() => document.querySelectorAll('.audit-item').length === 100)
    const text = await frame.locator('.audit-list').textContent()
    assert.ok(text?.includes('封驳') && !text.includes('交旨'))
    await frame.locator('#audit-query').fill('实际记录 999')
    await frame.waitForFunction(() => document.querySelectorAll('.audit-item').length === 1)
    const downloadEvent = page.waitForEvent('download')
    await frame.locator('[data-action="export-audit"]').click()
    const download = await downloadEvent
    const exported = JSON.parse(await readFile((await download.path())!, 'utf8'))
    assert.equal(exported.length, 1000, '导出不受当前筛选和可见批次限制')
    assert.ok(exported.some((e: any) => e.detail === '实际记录 999'))
  })
  await check('I10：同页更新不重播入场动画', async () => {
    const before = await frame.locator('.reveal').first().evaluate(el => {
      ;(window as any).revealBeforeRefresh = el
      return el.getAnimations().map(animation => animation.startTime)
    })
    await refresh()
    const after = await frame.locator('.reveal').first().evaluate(el => ({
      retained: el === (window as any).revealBeforeRefresh,
      animationName: getComputedStyle(el).animationName,
      starts: el.getAnimations().map(animation => animation.startTime),
    }))
    if (after.retained) assert.deepEqual(after.starts, before, '无变化刷新不能重新启动动画')
    else assert.equal(after.animationName, 'none', '同页重绘不能重播入场动画')
  })
  await check('I06/U02/U05/V04：朝议字段、只读作用范围与锁定名单', async () => {
    await page.evaluate(() => { (window as any).fixture.court.session = null })
    await refresh()
    await route('court', '#court-title')
    await frame.locator('#court-title').fill('')
    await frame.locator('[data-court="start"]').click()
    await frame.waitForFunction(() => document.querySelector('#court-title')?.getAttribute('aria-invalid') === 'true')
    assert.equal(await frame.locator('#court-title').getAttribute('aria-invalid'), 'true')
    assert.equal(await frame.locator('#court-title').evaluate(el => el === document.activeElement), true)
    await frame.locator('#court-title').fill('检验议题')
    assert.ok((await frame.locator('#court-title-count').textContent())?.includes('4/60'))
    await frame.locator('[data-court="guide"]').click()
    assert.ok((await frame.locator('#court-help').textContent())?.includes('文档项目'))
    assert.ok((await frame.locator('#court-help').textContent())?.includes('s1'))
    await frame.locator('[data-court="help-close"]').click()
    assert.ok(await frame.locator('.court-throne svg').count() > 0)
    await page.evaluate(() => {
      const c = (window as any).fixture.court
      c.session = { id: 'locked', topic: { title: '已开殿', prompt: '' }, phase: 'running', officials: c.defaults, statements: [], maxRounds: 2, round: 1, emperorNotes: [], createdAt: new Date().toISOString() }
    })
    await refresh()
    await frame.locator('.court-talk-panel h2').filter({ hasText: '已开殿' }).waitFor()
    assert.equal(await frame.locator('.court-seat:not([disabled])').count(), 0)
    assert.ok((await frame.locator('.court-page').textContent())?.includes('本场名单已锁定'))
    await frame.locator('[data-court="duties"]').click()
    await frame.locator('#court-help:popover-open').waitFor()
    assert.ok(await frame.locator('#court-help .court-duty').count() > 0)
    assert.equal(await frame.locator('.court-drawer').count(), 0)
    await frame.locator('#court-help [data-court="help-close"]').click()
  })
  await check('U04：朝报进入自动采集，新闻年龄只改文本，不请求、不重建', async () => {
    await page.evaluate(() => {
      const w = window as any
      const m = w.fixture.morning
      m.items[0].publishedAt = new Date(Date.now() - 50 * 60000).toISOString()
      m.status = 'ok'
    })
    await frame.evaluate(() => {
      const w = window as any
      w.originalTimeout = window.setTimeout
      window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: any[]) => {
        if (delay === 60000 && typeof callback === 'function') w.ageUpdate = callback
        return w.originalTimeout(callback, delay, ...args)
      }) as typeof window.setTimeout
    })
    const before = await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'morning' && m.payload.action === 'refresh').length)
    await route('morning', '.morning-list')
    await frame.locator('.morning-list[aria-busy="false"]').waitFor()
    assert.equal(await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'morning' && m.payload.action === 'refresh').length), before + 1)
    await refresh()
    assert.equal(await frame.locator('#morning-age,[data-morning="refresh"],.morning-source-warning').count(), 0)
    const age = frame.locator('[data-morning-age]').first()
    const originalAge = await age.textContent()
    const requests = await page.evaluate(() => (window as any).messages.length)
    await age.evaluate(el => {
      const w = window as any
      w.ageNode = el
      w.actualNow = Date.now
      Date.now = () => w.actualNow() + 2 * 60000
      w.ageUpdate()
    })
    assert.notEqual(await age.textContent(), originalAge, '新闻相对时间随时钟更新')
    assert.equal(await age.evaluate(el => el === (window as any).ageNode), true, '仅时间文本更新，原节点保持')
    assert.equal(await page.evaluate(() => (window as any).messages.length), requests)
    await frame.evaluate(() => { const w = window as any; Date.now = w.actualNow; window.setTimeout = w.originalTimeout })
    await page.screenshot({ path: '/tmp/onenpc-p23-morning.png' })
  })
  assert.deepEqual(errors, [], '浏览器页面错误')
} finally { await close() }
console.log(`P2/P3 浏览器回归：${passed} 项通过，${failures.length} 项失败`)
assert.deepEqual(failures, [])
