import test from 'node:test'
import assert from 'node:assert/strict'
import { uiHarness } from './ui-test-harness.ts'

test('成效查询走完整台账接口，空样本和错误可见且不影响分页', async () => {
  const h = await uiHarness()
  try {
    await h.page.evaluate(() => {
      const w = window as any
      w.responses.metrics = [{
        sessionId: 's1', counts: { received: 125, real: 0, simulation: 124, unverified: 1, delivered: 0, stopped: 0, canceled: 0 },
        rates: { automaticDelivery: { value: null }, qualityRejection: { value: null }, interventionsPerTask: { value: null } },
      }]
    })
    await h.route('settings', '.settings-detail-panel')
    await h.frame.getByRole('tab', { name: '办旨成效', exact: true }).click()
    await h.frame.locator('#metrics-from').fill('2026-11-01T00:00')
    await h.frame.locator('[data-action="metrics-query"]').click()
    await h.frame.locator('#metrics-result').getByText('会话 s1').waitFor()
    assert.match(await h.frame.locator('#metrics-result').innerText(), /受理 125.*模拟 124/)
    assert.match(await h.frame.locator('#metrics-result').innerText(), /无样本/)
    const request = await h.page.evaluate(() => (window as any).messages.find((m: any) => m.action === 'metrics'))
    assert.equal(request.payload.from, new Date('2026-11-01T00:00').toISOString())
    await h.page.evaluate(() => { (window as any).failures.metrics = '窗口开始须早于结束' })
    await h.frame.locator('[data-action="metrics-query"]').click()
    await h.frame.locator('#metrics-result [role="alert"]').getByText('窗口开始须早于结束').waitFor()
    assert.equal(await h.frame.locator('[data-action="metrics-query"]').isEnabled(), true)
    assert.deepEqual(h.errors, [])
  } finally { await h.close() }
})
