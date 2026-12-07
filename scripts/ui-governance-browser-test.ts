import test from 'node:test'
import assert from 'node:assert/strict'
import { uiHarness } from './ui-test-harness.ts'
import { projectTask } from '../src/view.ts'
import { stopRecord } from '../src/governance.ts'
import type { Task } from '../src/domain.ts'

test('立项合同失败在真实浏览器两种布局显示原文缺口与补齐条件，不误报状态待核', async () => {
  const stop = stopRecord({ code: 'plan-contract-invalid', reason: '立项合同补正两次后仍无效：未覆盖原文 [6,20)：分工预算与交旨',
    calls: 3, steps: 11, maxCalls: 16, maxSteps: 80, artifacts: [], unknown: false })
  const raw: Task = { id: '33333333-3333-3333-3333-333333333333', revision: 1, source: 'ui',
    sessionId: 's1', text: '写入正文；分工预算与交旨', status: 'stopped', stop, stopReason: stop.reason,
    archived: false, createdAt: '2026-12-02T00:00:00Z', round: 1, calls: 3, steps: 11, rejections: 0,
    attempts: [], artifacts: [], checks: [], reviews: [], proposals: [], negative: [] }
  const projected = projectTask(raw, [])
  const h = await uiHarness()
  try {
    await h.page.evaluate(t => { (window as any).fixture.tasks = [t] }, projected)
    await h.refresh()
    for (const layout of ['recommended', 'canvas']) {
      await h.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
      await h.frame.getByRole('tab', { name: '界面外观', exact: true }).click()
      await h.frame.locator('#layout-choice').selectOption(layout)
      await h.frame.locator('[data-action="save-settings"]').click()
      await h.route(`task/${raw.id}`, layout === 'recommended' ? '.rec-full' : '.detail-heading')
      const text = await h.frame.locator('body').innerText()
      assert.match(text, /立项合同补正两次后仍无效/)
      assert.match(text, /分工预算与交旨/)
      assert.match(text, /补齐完整原旨需求及验收映射后重新立项/)
      assert.doesNotMatch(text, /状态待核|核对精确执行身份和结果/)
    }
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

// 维护旧官方治理协议的表单检查；不代表常规菜单仍展示这些入口。
test('真实浏览器展示模型调用额度，施工合同错误不被并存预算耗尽覆盖', async () => {
  const stop = stopRecord({ code: 'work-contract-invalid', phase: 'work',
    reason: '施工回奏补正两次后仍无效：本项 remaining 越界', calls: 29, commandCalls: 13,
    steps: 32, maxCalls: 16, maxSteps: 80, artifacts: [], unknown: false })
  const raw: Task = { id: '44444444-4444-4444-4444-444444444444', revision: 1, source: 'ui',
    sessionId: 's1', text: '分项完成', status: 'stopped', stop, stopReason: stop.reason,
    archived: false, createdAt: '2026-12-02T00:00:00Z', round: 1, calls: 29, commandCalls: 13,
    steps: 32, rejections: 0, attempts: [], artifacts: [], checks: [], reviews: [], proposals: [], negative: [] }
  const h = await uiHarness()
  try {
    await h.page.evaluate(t => { (window as any).fixture.tasks = [t] }, projectTask(raw, []))
    await h.refresh()
    for (const layout of ['recommended', 'canvas']) {
      await h.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
      await h.frame.getByRole('tab', { name: '界面外观', exact: true }).click()
      await h.frame.locator('#layout-choice').selectOption(layout)
      await h.frame.locator('[data-action="save-settings"]').click()
      await h.route(`task/${raw.id}`, layout === 'recommended' ? '.rec-full' : '.detail-heading')
      if (layout === 'recommended') {
        const history = h.frame.locator('.rec-fold').filter({ hasText: '办旨总账' })
        if (await history.getAttribute('open') === null) await history.locator(':scope > summary').click()
      }
      const text = await h.frame.locator('body').innerText()
      assert.match(text, /施工回奏补正两次后仍无效/)
      assert.match(text, /明确扩容累计预算/)
      assert.doesNotMatch(text, /状态待核|核对精确执行身份和结果/)
      assert.match(text, /(?:模型调用|调用)\s*16\s*\/\s*16/)
      assert.doesNotMatch(text, /(?:模型调用|调用)\s*29\s*\//)
    }
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

async function openProtocolForm(h: Awaited<ReturnType<typeof uiHarness>>, id: string, kind: string) {
  await h.frame.evaluate(({ id, kind }) => {
    const button = document.createElement('button')
    button.dataset.action = 'governance'
    button.dataset.id = id
    button.dataset.kind = kind
    document.body.append(button)
    button.click()
    button.remove()
  }, { id, kind })
}

test('两种布局隐藏常规人工按钮，保留官方治理协议表单与后端拒绝处理', async () => {
  const h = await uiHarness()
  const id = '11111111-1111-1111-1111-111111111111'
  try {
    await h.page.evaluate(id => {
      const w = window as any
      const t = structuredClone(w.fixture.tasks[0])
      t.id = id
      t.revision = 10
      t.status = 'stopped'
      t.stop = { category: 'unknown', kind: 'restart', reason: '精确执行待核',
        condition: '先对账', actions: ['reconcile', 'export'] }
      t.raw = { task: { activeAttempt: 'a1', plan: { kind: 'answer', factors: {}, scope: [], checks: [],
        criteria: [{ id: 'A1', text: '完整回答', requirementIds: ['R1'], checkIds: [], observationIds: ['O1'] }] },
        negative: [{ fingerprint: 'fp', bodyHash: 'hash', alternative: '不能自动填写解决依据' }] } }
      t.budget = { ...t.budget, calls: 5, steps: 10, maxCalls: 16, maxSteps: 80 }
      t.rounds.at(-1).nodes[0].input = { source: 'dispatch', at: '2026-11-23T00:00:00Z',
        requirement: '派发时原旨', goal: '本轮查证', cwd: '/tmp/ui-only', range: 'a.txt',
        acceptance: [{ id: 'A1', text: '派发时标准', state: 'pass' }], orders: [], dependencies: [], rejections: [], stop: null,
        plan: t.raw.task.plan, usage: { calls: 3, steps: 5 }, proposals: [],
        negative: [{ approach: '<旧做法>', rootCause: '未覆盖原旨', alternative: '逐项核对' }] }
      // 奏卷按办差冻结输入查阅，不以节点今日输入覆盖已留档正文。
      const node = t.rounds.at(-1).nodes[0]
      const attempt = node.attempts.find((a: any) => a.id === node.latestAttempt)
      if (attempt) attempt.input = structuredClone(node.input)
      w.fixture.tasks = [t]
    }, id)
    await h.refresh()
    for (const layout of ['recommended', 'canvas']) {
      await h.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
      await h.frame.getByRole('tab', { name: '界面外观', exact: true }).click()
      await h.frame.locator('#layout-choice').selectOption(layout)
      await h.frame.locator('[data-action="save-settings"]').click()
      await h.route(layout === 'recommended' ? `task/${id}` : 'tasks', layout === 'recommended' ? '.rec-full' : '.canvas-main')
      if (layout === 'canvas') {
        await h.frame.locator('[data-action="task-detail"]').first().click()
        await h.frame.locator('.task-detail-panel').waitFor()
      }
      if (layout === 'recommended') {
        const nodeId = await h.page.evaluate(() => (window as any).fixture.tasks[0].rounds.at(-1).nodes[0].id)
        await h.frame.locator(`.rec-full [data-action="node"][data-node="${nodeId}"]`).first().click()
        await h.frame.locator('[data-frozen-input]').getByText('派发时计划与预算').waitFor()
        await h.frame.locator('[data-fold$="/dispatch-negative"] > summary').first().click()
        assert.match(await h.frame.locator('[data-frozen-input]').innerText(), /<旧做法>/)
        assert.match(await h.frame.locator('#node-detail-content').innerText(), /派发时原旨/)
        assert.equal(await h.frame.locator('[data-frozen-input] pre script').count(), 0)
        await h.frame.locator('.node-detail-panel [data-action="close"]').first().click()
      }
      assert.equal(await h.frame.locator('[data-action="resume"], [data-action="stop"], [data-action="knowledge"]').count(), 0)
      assert.equal(await h.frame.locator('[data-action="governance"], [data-action="change-tier"]').count(), 0)
      await openProtocolForm(h, id, 'reconcile')
      await h.frame.locator('#governance-form button[type="submit"]').click()
      await h.frame.locator('#governance-status').getByText('裁定请求已呈交', { exact: false }).waitFor()
      const request = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').at(-1))
      assert.deepEqual(request.payload, { id, action: 'reconcile', options: {} })
      await h.frame.locator('.modal-heading [data-action="close"]').click()
      if (layout === 'canvas') await h.frame.locator('.task-detail-panel [data-action="close"]').first().click()
    }
    await h.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
    await h.frame.getByRole('tab', { name: '界面外观', exact: true }).click()
    await h.frame.locator('#layout-choice').selectOption('recommended')
    await h.frame.locator('[data-action="save-settings"]').click()
    await h.route(`task/${id}`, '.rec-full')
    await h.page.evaluate(() => {
      const t = (window as any).fixture.tasks[0]
      delete t.raw.task.activeAttempt
      t.stop = { category: 'capability', kind: 'capability', reason: '模型恢复', condition: '核对能力', actions: ['resume'] }
      t.revision++
    })
    await h.refresh()
    await openProtocolForm(h, id, 'criteria')
    await h.frame.locator('#governance-json').fill('{')
    await h.frame.locator('#governance-reason').fill('补齐条陈')
    const before = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').length)
    await h.frame.locator('#governance-form button[type="submit"]').click()
    await h.frame.locator('#form-error').getByText('有效 JSON', { exact: false }).waitFor()
    assert.equal(await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').length), before)
    await h.frame.locator('#governance-json').fill('[{"id":"A1","text":"完整回答","requirementIds":["R1"],"checkIds":[],"observationIds":["O1"]}]')
    await h.frame.locator('#governance-form button[type="submit"]').click()
    await h.frame.locator('#governance-status').getByText('裁定请求已呈交', { exact: false }).waitFor()
    let request = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').at(-1))
    assert.deepEqual(request.payload.options.criteria[0].requirementIds, ['R1'])
    await h.frame.locator('.modal-heading [data-action="close"]').click()
    for (const [kind, json, reason] of [
      ['budget', '{"maxCalls":24,"maxSteps":120}', '追加额度'],
      ['revise', '{"plan":{"kind":"answer","factors":{"files":1},"scope":[],"checks":[],"criteria":[{"id":"A1","text":"完整回答","requirementIds":["R1"],"checkIds":[],"observationIds":["O1"]}]},"evidence":[{"fingerprint":"fp","bodyHash":"hash","resolution":"收敛范围并重新核验"}]}', '换新做法'],
    ]) {
      await openProtocolForm(h, id, kind)
      if (kind === 'revise') {
        const template = JSON.parse(await h.frame.locator('#governance-json').inputValue())
        assert.deepEqual(template.evidence, [{ fingerprint: 'fp', bodyHash: 'hash', resolution: '' }])
        await h.frame.locator('#governance-reason').fill(reason)
        const before = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').length)
        await h.frame.locator('#governance-form button[type="submit"]').click()
        await h.frame.locator('#form-error').getByText('解决依据', { exact: false }).waitFor()
        assert.equal(await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').length), before)
      }
      await h.frame.locator('#governance-json').fill(json)
      await h.frame.locator('#governance-reason').fill(reason)
      await h.frame.locator('#governance-form button[type="submit"]').click()
      await h.frame.locator('#governance-status').getByText('裁定请求已呈交', { exact: false }).waitFor()
      request = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').at(-1))
      assert.equal(request.payload.options.reason, reason)
      assert.equal(request.payload.action, kind)
      await h.frame.locator('.modal-heading [data-action="close"]').click()
    }
    await openProtocolForm(h, id, 'criteria')
    await h.frame.locator('#governance-reason').fill('修改标准')
    // 表单打开后后端拒绝裁定，不能从本地旧快照擅自放行。
    await h.page.evaluate(() => {
      const w = window as any
      const t = w.fixture.tasks[0]
      t.raw.task.compensationBlock = { error: '合同待核' }
      t.revision++
      w.failures['task-action'] = '在途或补偿未结，请先按原合同对账'
    })
    await h.frame.locator('#governance-form button[type="submit"]').click()
    await h.frame.locator('#form-error').getByText('补偿未结', { exact: false }).waitFor()
    assert.equal(await h.frame.locator('#governance-status').textContent(), '')
    assert.equal(await h.frame.locator('#governance-form button[type="submit"]').isDisabled(), false)
    await h.frame.locator('.modal-heading [data-action="close"]').click()
    await h.page.evaluate(() => { delete (window as any).failures['task-action'] })
    await openProtocolForm(h, id, 'notify')
    await h.frame.locator('#governance-form button[type="submit"]').click()
    await h.frame.locator('#governance-status').getByText('裁定请求已呈交', { exact: false }).waitFor()
    request = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').at(-1))
    assert.deepEqual(request.payload, { id, action: 'notify', options: {} })
    assert.equal(await h.page.evaluate(() => (window as any).messages.some((m: any) => m.action === 'copy-text')), false)
    assert.deepEqual(h.errors, [])
  } catch (error) {
    console.error({ errors: h.errors, page: await h.frame.evaluate(() => ({
      hash: location.hash, layout: document.body.dataset.layout,
      warning: document.querySelector('.alert-banner')?.textContent,
      tasks: (window as any).NPCAPI.read().tasks.map((t: any) => ({ id: t.id, summaryOnly: t.summaryOnly, detailError: t.detailError })),
    })) })
    throw error
  } finally { await h.close() }
})

test('裁变表单仅预填当前方案负证据，同范围换算法提供逐缺陷正文入口', async () => {
  const h = await uiHarness()
  try {
    const id = await h.page.evaluate(() => {
      const t = (window as any).fixture.tasks[0]
      t.id = '22222222-2222-2222-2222-222222222222'
      t.status = 'stopped'
      t.stop = { kind: 'breaker', reason: '本段三驳', condition: '提交新方案与逐项解决依据' }
      t.rejectionDecisionAvailable = true
      t.revision = 20
      t.raw = { task: {
        plan: { kind: 'change', scope: ['a.txt'], proposal: { changes: '逐项扫描', verification: '检查正文', done: '完成' } },
        negative: [
          { fingerprint: 'old', bodyHash: 'old-hash', rootCause: '旧方案问题' },
          { fingerprint: 'current', bodyHash: 'current-hash', rootCause: '扫描遗漏' },
        ],
      } }
      t.revisionNegatives = [t.raw.task.negative[1]]
      return t.id
    })
    await h.refresh()
    await h.route(`task/${id}`, '.rec-full')
    await h.frame.locator('[data-action="governance"][data-kind="revise"]').first().click()
    const template = JSON.parse(await h.frame.locator('#governance-json').inputValue())
    assert.equal(template.evidence.length, 1)
    assert.equal(template.evidence[0].fingerprint, 'current')
    assert.equal(template.evidence[0].bodyHash, 'current-hash')
    assert.equal(template.evidence[0].proposalChange.previous, '逐项扫描')
    assert.equal(template.evidence[0].proposalChange.next, '')
    assert.equal(template.evidence[0].proposalChange.rootCause, '扫描遗漏')
    assert.equal(template.evidence[0].proposalChange.previousPlanHash, undefined)
    assert.equal(template.evidence[0].proposalChange.nextPlanHash, undefined)
    template.plan.proposal.changes = '构建索引后查询'
    template.evidence[0].resolution = '针对扫描遗漏，将逐项扫描改为构建索引后查询，索引覆盖全部条目并重新检查正文'
    template.evidence[0].proposalChange.next = '构建索引后查询'
    await h.frame.locator('#governance-json').fill(JSON.stringify(template))
    await h.frame.locator('#governance-reason').fill('同范围更换算法')
    await h.frame.locator('#governance-form button[type="submit"]').click()
    await h.frame.locator('#governance-status').getByText('裁定请求已呈交', { exact: false }).waitFor()
    const request = await h.page.evaluate(() => (window as any).messages.filter((m: any) => m.action === 'task-action').at(-1))
    assert.equal(request.payload.action, 'revise')
    assert.deepEqual(request.payload.options.evidence, template.evidence)
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})

test('两种布局显示真实待核Token与未配置硬限，不绘制虚构进度', async () => {
  const h = await uiHarness()
  try {
    const id = await h.page.evaluate(() => {
      const t = (window as any).fixture.tasks[0]
      t.budget.tokens = '42（另有待核/预留）'
      t.budget.maxTokens = '未配置硬限'
      return t.id
    })
    await h.refresh()
    for (const layout of ['recommended', 'canvas']) {
      await h.frame.getByRole('button', { name: '朝廷设置', exact: true }).click()
      await h.frame.getByRole('tab', { name: '界面外观', exact: true }).click()
      await h.frame.locator('#layout-choice').selectOption(layout)
      await h.frame.locator('[data-action="save-settings"]').click()
      await h.route(`task/${id}`, layout === 'recommended' ? '.rec-full' : '.detail-heading')
      if (layout === 'recommended') {
        const history = h.frame.locator('.rec-fold').filter({ hasText: '办旨总账' })
        if (await history.getAttribute('open') === null) await history.locator(':scope > summary').click()
      }
      assert.match(await h.frame.locator('body').innerText(), /42（另有待核\/预留）/)
      assert.match(await h.frame.locator('body').innerText(), /未配置硬限/)
      assert.equal(await h.frame.locator('[style*="NaN"]').count(), 0)
    }
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})
