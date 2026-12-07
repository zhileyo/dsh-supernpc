import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as court from '../src/court.ts'
import { Store } from '../src/store.ts'

test('每来源最近十二场只限制显示，历史正文与跨会话记录在重读后仍保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-court-history-'))
  const store = new Store(dir)
  try {
    const state = store.courtRead()
    const ids: Record<string, string[]> = { s1: [], s2: [] }
    for (let i = 0; i < 15; i += 1) {
      for (const sessionId of ['s1', 's2']) {
        const session = court.createCourtSession(state, { title: `${sessionId} 第 ${i + 1} 场`, sessionId })
        ids[sessionId].push(session.id)
        court.appendStatement(session, { officialId: 'zhongshu', text: `历史原文 ${i}`, mode: 'sim' })
        court.concludeCourt(session)
      }
    }
    store.courtWrite(state)
    const saved = store.courtRead()
    assert.equal(saved.sessions.length, 30)
    for (const sessionId of ['s1', 's2']) {
      const owned = saved.sessions.filter(s => s.sessionId === sessionId)
      const before = JSON.stringify(saved)
      const view = court.courtView({ ...saved, sessions: owned })
      assert.deepEqual(view.sessions.map(s => s.id), ids[sessionId].slice(-12).reverse())
      assert.equal(view.session?.id, ids[sessionId].at(-1))
      assert.match(court.courtMarkdown(owned[0]), /历史原文 0/)
      assert.deepEqual(court.courtSummary(owned[0]).statementCounts, { llm: 0, sim: 1, error: 0 })
      assert.equal(JSON.stringify(saved), before)
    }
    const all = court.courtView(saved)
    assert.equal(all.sessions.length, 24, '未预筛选的视图也按来源分别限制显示')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('精确取消释放不响应信号的悬挂模型，不追加拟对且不影响其他来源', { timeout: 1000 }, async () => {
  const calls = court.createCourtCancellation()
  const state = court.emptyCourt()
  const first = court.createCourtSession(state, { title: '甲议', sessionId: 's1' })
  const second = court.createCourtSession(state, { title: '乙议', sessionId: 's2' })
  const handle = calls.begin(first, 's1')
  const other = calls.begin(second, 's2')
  const before = structuredClone(first)
  let modelSignal: AbortSignal | undefined
  const pending = handle.run(async signal => {
    modelSignal = signal
    return await new Promise<string>(() => {})
  })
  const rejected = assert.rejects(pending, /取消/)
  assert.equal(calls.cancel('s2', first.id), false)
  assert.equal(calls.cancel('s1', '不存在'), false)
  assert.equal(handle.signal.aborted, false)
  assert.equal(calls.cancel('s1', first.id), true)
  assert.equal(modelSignal?.aborted, true)
  await rejected
  assert.throws(() => handle.throwIfAborted(), /取消/)
  assert.deepEqual(first, before, '取消本步不结朝、不伪造模型错误拟对')
  assert.equal(other.signal.aborted, false)
  assert.equal(await other.run(async () => '乙会话仍可奏对'), '乙会话仍可奏对')
  handle.finish()
  other.finish()
  assert.equal(calls.cancel('s1', first.id), false)
})

test('来源校验与同场互斥，旧句柄清理不能解除新一步取消保护', async () => {
  const calls = court.createCourtCancellation()
  const session = court.createCourtSession(court.emptyCourt(), { title: '归属校验', sessionId: 's1' })
  assert.throws(() => calls.begin(session, 's2'), /归属/)
  const unowned = court.createCourtSession(court.emptyCourt(), { title: '无来源' })
  assert.throws(() => calls.begin(unowned, ''), /归属/)
  const first = calls.begin(session, 's1')
  assert.throws(() => calls.begin(session, 's1'), /在途/)
  first.finish()
  const second = calls.begin(session, 's1')
  first.finish()
  assert.equal(calls.cancel('s1', session.id), true)
  await assert.rejects(second.run(async () => '不应启动'), /取消/)
  second.finish()
})

test('晚到模型结果不能写回取消后的场次，其他会话 CAS 保存保留且旧快照仍拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-court-cancel-'))
  const store = new Store(dir)
  try {
    const calls = court.createCourtCancellation()
    const state = store.courtRead()
    const first = court.createCourtSession(state, { title: '甲议', sessionId: 's1' })
    const second = court.createCourtSession(state, { title: '乙议', sessionId: 's2' })
    store.courtWrite(state)
    const before = structuredClone(first)
    const handle = calls.begin(first, 's1')
    let resolve!: (value: string) => void
    const model = new Promise<string>(done => { resolve = done })
    const job = (async () => {
      try {
        const text = await handle.run(async () => await model)
        handle.throwIfAborted()
        court.appendStatement(first, { officialId: 'zhongshu', text, mode: 'llm' })
        store.courtSaveSession(first, before)
      } finally { handle.finish() }
    })()
    const rejected = assert.rejects(job, /取消/)
    const secondBefore = structuredClone(second)
    court.sayByEmperor(second, '乙议保留')
    store.courtSaveSession(second, secondBefore)
    assert.equal(calls.cancel('s1', first.id), true)
    await rejected
    resolve('晚到的真实模型文本')
    await model
    await Promise.resolve()
    const saved = store.courtRead()
    assert.deepEqual(saved.sessions.find(s => s.id === first.id), before)
    assert.equal(saved.sessions.find(s => s.id === second.id)?.emperorNotes[0].text, '乙议保留')
    const changed = structuredClone(before)
    court.sayByEmperor(changed, '取消后另一步更新')
    store.courtSaveSession(changed, before)
    assert.throws(() => store.courtSaveSession(first, before), /版本冲突/)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('宿主取消传播至在途句柄，已完成模型与保存之间的取消也能拦截', async () => {
  const calls = court.createCourtCancellation()
  const session = court.createCourtSession(court.emptyCourt(), { title: '关闭', sessionId: 's1' })
  const shutdown = new AbortController()
  const handle = calls.begin(session, 's1', shutdown.signal)
  assert.equal(await handle.run(async () => '已完成模型'), '已完成模型')
  shutdown.abort(new Error('宿主取消'))
  assert.equal(handle.signal.aborted, true)
  assert.throws(() => handle.throwIfAborted(), /宿主取消/)
  handle.finish()
  const preAborted = calls.begin(session, 's1', shutdown.signal)
  let started = false
  await assert.rejects(preAborted.run(async () => { started = true; return '不应调用' }), /宿主取消/)
  assert.equal(started, false)
  preAborted.finish()
})
