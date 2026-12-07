import assert from 'node:assert/strict'
import { chromium, type Frame } from 'playwright-core'
import { uiDocument } from './ui-document.ts'
import { createServer } from 'node:http'

// 真 Chrome DOM 回归；构建版使用消息桥替身，不读取真实宿主或任务台账。
const browser = await chromium.launch({
  ...(process.env.NPC_CHROME_PATH ? { executablePath: process.env.NPC_CHROME_PATH } : { channel: 'chrome' }),
  headless: true,
})
let passed = 0
const failures: string[] = []
const html = await uiDocument()
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  response.end(request.url?.startsWith('/ui') ? html : '<!doctype html><body></body>')
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const origin = `http://127.0.0.1:${address.port}`
try {
  for (const built of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(new URL('../docs/ui-prototype/variant.html', import.meta.url).href, { waitUntil: 'domcontentloaded', timeout: 15000 })
    await page.locator('body[data-ready="true"]').waitFor()
    const seed = await page.evaluate(() => (window as any).NPCAPI.read())
    let frame: Frame = page.mainFrame()
    if (built) {
      await page.goto(origin)
      await page.evaluate(({ origin, seed }) => {
        const w = window as any
        w.fixture = seed
        w.messages = []
        window.addEventListener('message', event => {
          const { channel, id, action, payload } = event.data || {}
          if (!id) return
          w.messages.push({ action, payload })
          let value: any
          if (action === 'appearance') value = { layout: 'canvas', design: 'paper', theme: 'light' }
          else if (['summaries', 'changes', 'more-tasks'].includes(action)) value = {
            tasks: w.fixture.tasks.map((task: any) => {
              const { rounds, raw, audit, delivery, acceptance, requirement, ...summary } = task
              return { ...summary, revision: task.revision ?? 1 }
            }),
            projects: w.fixture.projects, defaultProjectId: w.fixture.defaultProjectId,
            storageWarning: '', hasMore: false,
          }
          else if (action === 'context') {
            const { court, morning, settings, projects, defaultProjectId, courtContext } = w.fixture
            value = { court, morning, settings, projects, defaultProjectId, courtContext }
          } else if (action === 'detail') {
            value = structuredClone(w.fixture.tasks.find((task: any) => task.id === payload.id))
            if (value) value.revision ??= 1
          } else if (action === 'audit') value = { items: [], hasMore: false, nextCursor: null }
          else if (action === 'export-task') {
            const task = w.fixture.tasks.find((task: any) => task.id === payload.id)
            value = task?.raw ?? { format: 'onenpc.v3', task, events: task?.audit ?? [] }
          } else if (action === 'export-audit') value = w.fixture.tasks.flatMap((task: any) => task.audit ?? [])
          else if (action === 'court' || action === 'morning') value = { [action]: w.fixture[action] }
          else value = true
          ;(event.source as Window).postMessage({ channel, id, value: structuredClone(value) }, '*')
        })
        const iframe = document.createElement('iframe')
        iframe.style.cssText = 'width:1440px;height:960px;border:0'
        iframe.src = `${origin}/ui`
        document.body.append(iframe)
      }, { origin, seed })
      const element = await page.locator('iframe').elementHandle()
      frame = (await element!.contentFrame())!
      await frame.locator('body[data-ready="true"]').waitFor()
    }
    await frame.evaluate(built => {
      const w = window as any
      const read = w.NPCAPI.read
      if (!built) w.NPCAPI.read = () => {
        const data = structuredClone(read())
        if (w.testOpening) data.court.session = null
        if (w.testRemoveEvidence) {
          data.tasks.find((t: any) => t.id === 'TASK-024').acceptance.forEach((a: any) => {
            delete a.evidenceRef
            a.evidenceHistory = []
          })
        }
        return data
      }
      document.body.dataset.layout = 'canvas'
    }, built)
    const refresh = () => frame.evaluate(async built => {
      if (built) await (window as any).NPCAPI.snapshot()
      else window.dispatchEvent(new Event('npc-data'))
    }, built)
    const route = async (hash: string) => {
      await frame.evaluate(hash => { location.hash = hash }, hash)
      await frame.locator(hash === 'court' ? '.court-page' : hash === 'tasks' ? '#task-search' : '.task-detail-panel').waitFor()
    }
    const check = async (name: string, run: () => Promise<void>) => {
      try { await run(); passed++; console.log(`通过 ${built ? '构建版' : '原型'}：${name}`) }
      catch (error) {
        const failure = `${built ? '构建版' : '原型'} ${name}: ${String(error)}`
        failures.push(failure)
        console.error(failure)
      }
    }
    await route('tasks')
    await check('检索输入刷新后保留选区', async () => {
      const input = frame.locator('#task-search')
      await input.fill('TASK')
      await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(1, 3, 'backward'))
      await refresh()
      assert.deepEqual(await input.evaluate((el: HTMLInputElement) => ({
        focus: document.activeElement === el, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection,
      })), { focus: true, start: 1, end: 3, direction: 'backward' })
      await input.fill('')
    })
    await route('court')
    await check('上谕文字、焦点和反向选区', async () => {
      const input = frame.locator('[data-court-input="note"]')
      await input.fill('刷新期间继续输入上谕')
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 7, 'backward'))
      await refresh()
      const result = await frame.evaluate(() => {
        const el = document.querySelector<HTMLTextAreaElement>('[data-court-input="note"]')!
        return { focus: document.activeElement === el, value: el.value,
          start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }
      })
      assert.deepEqual(result, { focus: true, value: '刷新期间继续输入上谕', start: 2, end: 7, direction: 'backward' })
    })
    if (built) await check('在办旨意活跃轮询不打断输入', async () => {
      const input = frame.locator('[data-court-input="note"]')
      await input.fill('轮询前的上谕')
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3, 'forward'))
      await frame.evaluate(() => {
        const w = window as any
        w.pollNotifies = 0
        w.pollReplies = 0
        window.addEventListener('npc-data', () => { w.pollNotifies++ })
        window.addEventListener('message', event => { if (event.source === parent) w.pollReplies++ })
      })
      const changes = await page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'changes').length)
      await page.waitForFunction(count => (window as any).messages.filter((m: any) => m.action === 'changes').length > count, changes, { timeout: 8000 })
      await frame.waitForFunction(() => (window as any).pollReplies > 0, undefined, { timeout: 5000 })
      assert.equal(await frame.evaluate(() => (window as any).pollNotifies), 0, '无变化游标不重绘')
      assert.equal(await input.evaluate(el => document.activeElement === el), true)
      assert.deepEqual(await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]), [1, 3])
      await page.keyboard.insertText('持续')
      assert.equal(await input.inputValue(), '轮持续的上谕')
    })
    await frame.evaluate(() => { (window as any).testOpening = true })
    if (built) await page.evaluate(() => { (window as any).fixture.court.session = null })
    await refresh()
    for (const field of ['title', 'prompt', 'rounds']) {
      await check(`议题字段 ${field} 连续刷新`, async () => {
        const input = frame.locator(`[data-court-input="${field}"]`)
        if (field === 'rounds') await input.selectOption('3')
        else await input.fill('连续输入的议题与缘起')
        await input.focus()
        for (let i = 0; i < 3; i++) await refresh()
        assert.equal(await input.evaluate(el => document.activeElement === el), true)
        assert.equal(await input.inputValue(), field === 'rounds' ? '3' : '连续输入的议题与缘起')
      })
    }
    await check('组合输入期间不拆除 DOM，提交后应用刷新', async () => {
      const input = frame.locator('[data-court-input="prompt"]')
      await input.focus()
      await input.evaluate(el => {
        ;(window as any).testComposingElement = el
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'yi' }))
      })
      await refresh()
      assert.equal(await frame.evaluate(() => (window as any).testComposingElement.isConnected), true)
      await input.evaluate((el: HTMLTextAreaElement) => {
        el.value = '议题组合已提交'
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '议题' }))
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertCompositionText' }))
      })
      await frame.waitForFunction(() => !(window as any).testComposingElement.isConnected)
      assert.equal(await input.inputValue(), '议题组合已提交')
      assert.equal(await input.evaluate(el => document.activeElement === el), true)
    })
    await check('长缘起输入的内部滚动与选区', async () => {
      const input = frame.locator('[data-court-input="prompt"]')
      await input.fill(Array.from({ length: 40 }, (_, i) => `第${i}行待议事项`).join('\n'))
      const before = await input.evaluate((el: HTMLTextAreaElement) => {
        el.setSelectionRange(10, 15, 'forward')
        el.scrollTop = 100
        return el.scrollTop
      })
      assert.ok(before > 0)
      await refresh()
      assert.equal(await input.evaluate(el => el.scrollTop), before)
    })
    await route('task/TASK-024')
    await frame.locator('#task-tab-evidence').click()
    await check('奏卷证据动作焦点与身份', async () => {
      const button = frame.locator('.task-detail-panel [data-action="evidence"][data-attempt]:visible').first()
      await button.focus()
      assert.equal(await button.evaluate(el => document.activeElement === el), true)
      const identity = await button.evaluate(el => ({ ...el.dataset }))
      const scope = await button.evaluate(el => el.closest('[data-focus-scope]')?.getAttribute('data-focus-scope'))
      await refresh()
      assert.deepEqual(await frame.evaluate(() => ({ ...(document.activeElement as HTMLElement).dataset })), identity)
      assert.equal(await frame.evaluate(() => document.activeElement?.closest('[data-focus-scope]')?.getAttribute('data-focus-scope')), scope)
    })
    await check('页签方向键指向新栏目', async () => {
      await frame.locator('#task-tab-overview').focus()
      await page.keyboard.press('ArrowDown')
      assert.equal(await frame.locator('#task-tab-evidence').evaluate(el => document.activeElement === el), true)
    })
    await check('奏卷底部导出动作刷新后可继续操作', async () => {
      const button = frame.locator('.task-detail-panel [data-action="export-task"]')
      await button.focus()
      await refresh()
      assert.equal(await button.evaluate(el => document.activeElement === el), true)
    })
    await check('证据消失回到阅读区，不误选其他证据', async () => {
      await frame.locator('.task-detail-panel [data-action="evidence"][data-attempt]:visible').first().focus()
      await frame.evaluate(() => { (window as any).testRemoveEvidence = true })
      if (built) await page.evaluate(() => {
        const w = window as any
        const task = w.fixture.tasks.find((t: any) => t.id === 'TASK-024')
        w.savedAcceptance = structuredClone(task.acceptance)
        task.acceptance.forEach((a: any) => { delete a.evidenceRef; a.evidenceHistory = [] })
        task.revision = (task.revision ?? 1) + 1
      })
      await refresh()
      if (built) await frame.waitForFunction(() => {
        const task = (window as any).NPCAPI.read().tasks.find((t: any) => t.id === 'TASK-024')
        return !task.summaryOnly && !task.detailLoading
      })
      assert.equal(await frame.locator('#task-detail-content').evaluate(el => document.activeElement === el), true)
      await frame.evaluate(() => { (window as any).testRemoveEvidence = false })
      if (built) await page.evaluate(() => {
        const w = window as any
        const task = w.fixture.tasks.find((t: any) => t.id === 'TASK-024')
        task.acceptance = w.savedAcceptance
        task.revision++
      })
      await refresh()
      await frame.locator('.task-detail-panel [data-action="evidence"][data-attempt]:visible').first().waitFor()
    })
    await frame.locator('#task-tab-flow').click()
    await frame.locator('.task-detail-panel [data-action="node"]').filter({ hasText: '刑部' }).first().click()
    await frame.locator('#node-tab-evidence').click()
    await check('节点核验对象刷新与嵌套返回', async () => {
      const button = frame.locator('.node-detail-panel [data-action="evidence"]:visible').first()
      await button.focus()
      const identity = await button.evaluate(el => ({ ...el.dataset }))
      await refresh()
      assert.deepEqual(await frame.evaluate(() => ({ ...(document.activeElement as HTMLElement).dataset })), identity)
      const attempt = frame.locator('.node-archive-attempt:visible').last()
      await attempt.evaluate(el => { (el as HTMLDetailsElement).open = true })
      const attemptId = await attempt.getAttribute('data-archive-attempt')
      const attemptSummary = attempt.locator(':scope > summary')
      await attemptSummary.focus()
      await refresh()
      assert.equal(await attemptSummary.evaluate(el => document.activeElement === el), true, '办差展开控件焦点')
      assert.equal(await attempt.getAttribute('data-archive-attempt'), attemptId)
      await frame.locator('#node-tab-input').click()
      assert.equal(await attempt.evaluate(el => (el as HTMLDetailsElement).open), true, '办差展开跨栏目保持')
      const summary = frame.locator('.node-detail-panel .artifact summary:visible').first()
      await summary.focus()
      const label = await summary.textContent()
      await refresh()
      assert.equal(await summary.evaluate(el => document.activeElement === el), true, '前置成果展开控件焦点')
      assert.equal(await summary.textContent(), label)
      await frame.locator('#node-tab-input').focus()
      await page.keyboard.press('ArrowDown')
      assert.equal(await frame.locator('#node-tab-evidence').evaluate(el => document.activeElement === el), true, '节点方向键')
      await frame.locator('.drawer-back').click()
      const returned = await frame.evaluate(() => {
        const el = [...document.querySelectorAll<HTMLElement>('.task-detail-panel [data-action="node"]')]
          .find(node => node.textContent?.includes('刑部'))!
        return { focused: document.activeElement === el, expected: { ...el.dataset },
          active: { ...(document.activeElement as HTMLElement)?.dataset } }
      })
      assert.equal(returned.focused, true, `嵌套返回触发点 ${JSON.stringify(returned)}`)
    })
    if (built) {
      await frame.locator('.task-detail-panel [data-action="close"]').first().click()
      await route('tasks')
      await page.evaluate(() => {
        document.body.style.margin = '0'
        document.querySelector('iframe')!.style.cssText = 'width:100%;height:100vh;border:0;display:block'
      })
      for (const width of [1440, 390]) {
        for (const layout of ['canvas', 'recommended']) {
          await check(`${width}px/${layout}：按下期间读账换版，松开仍完成原生查看详情`, async () => {
            await page.setViewportSize({ width, height: 960 })
            await frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
            await frame.getByRole('tab', { name: '界面与数据', exact: true }).click()
            await frame.locator('#layout-choice').selectOption(layout)
            await frame.getByRole('button', { name: '关闭朝廷设置', exact: true }).click()
            await frame.locator('[data-action="board-focus"][data-id="TASK-024"]').click()
            await frame.waitForFunction(() => {
              const task = (window as any).NPCAPI.read().tasks.find((t: any) => t.id === 'TASK-024')
              return !task.summaryOnly && !task.detailLoading
            }, undefined, { timeout: 5000 })
            // 等准备阶段的选旨 click 释放指针并完成重绘，再保留待测目标。
            await frame.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
            const button = frame.locator('[data-action="task-detail"][data-id="TASK-024"]').first()
            await button.scrollIntoViewIfNeeded()
            const original = await button.elementHandle()
            assert.ok(original)
            await original.evaluate(el => {
              const w = window as any
              const trace = { notifications: 0, events: [] as { type: string; trusted: boolean; original: boolean }[] }
              w.pointerTrace = trace
              const record = (event: Event) => trace.events.push({
                type: event.type, trusted: event.isTrusted,
                original: (event.target as Element).closest('[data-action="task-detail"]') === el,
              })
              for (const type of ['pointerdown', 'pointerup', 'click']) el.addEventListener(type, record)
              const notified = () => { trace.notifications++ }
              window.addEventListener('npc-data', notified)
              w.pointerCleanup = () => {
                window.removeEventListener('npc-data', notified)
                for (const type of ['pointerdown', 'pointerup', 'click']) el.removeEventListener(type, record)
              }
            })
            const bounds = await button.boundingBox()
            assert.ok(bounds && bounds.width > 0 && bounds.height > 0)
            await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
            const marker = `指针期间读账 ${width}/${layout}`
            try {
              await page.mouse.down()
              const revision = await page.evaluate(marker => {
                const task = (window as any).fixture.tasks.find((t: any) => t.id === 'TASK-024')
                task.requirement = marker
                task.revision = (task.revision ?? 1) + 1
                return task.revision
              }, marker)
              await frame.evaluate(async () => { await (window as any).NPCAPI.refresh() })
              assert.equal(await frame.evaluate(() => (window as any).NPCAPI.read().tasks.find((t: any) => t.id === 'TASK-024').revision), revision, '鼠标仍按住时已收到新版摘要')
              assert.ok(await frame.evaluate(() => (window as any).pointerTrace.notifications) > 0, '确实触发刷新，不能由无变化 skip-notify 假通过')
              assert.equal(await original.evaluate(el => el.isConnected), true, '刷新不能拆除按下时的原目标')
              assert.equal(await frame.locator('.task-detail-panel').count(), 0, '松开前不提前执行业务动作')
              await page.mouse.up()
              await frame.locator('.task-detail-panel[data-task="TASK-024"]').waitFor()
              assert.deepEqual(await frame.evaluate(() => (window as any).pointerTrace.events), [
                { type: 'pointerdown', trusted: true, original: true },
                { type: 'pointerup', trusted: true, original: true },
                { type: 'click', trusted: true, original: true },
              ], '原鼠标点击必须完整分发且只分发一次')
              await frame.locator('.task-detail-panel [data-original]').filter({ hasText: marker }).waitFor()
              await frame.waitForFunction(() => {
                const task = (window as any).NPCAPI.read().tasks.find((t: any) => t.id === 'TASK-024')
                return !task.summaryOnly && !task.detailLoading
              }, undefined, { timeout: 5000 })
              assert.equal(await original.evaluate(el => el.isConnected), false, '松开后延后的重绘必须落地')
            } finally {
              await page.mouse.up()
              await frame.evaluate(() => { (window as any).pointerCleanup() })
              const close = frame.locator('.task-detail-panel [data-action="close"]').first()
              if (await close.isVisible()) await close.click()
            }
          })
        }
      }
    }
    assert.deepEqual(errors, [], '页面不能出现脚本错误')
    await page.close()
  }
} finally {
  await browser.close()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}
console.log(`焦点回归：${passed} 项通过，${failures.length} 项失败`)
assert.deepEqual(failures, [])
