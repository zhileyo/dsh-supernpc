import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../src/store.ts'
import { notifyDelivery, harnessNotifier } from '../src/notification.ts'
import { researchSources, validateResearch } from '../src/research.ts'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { parseIntake } from '../src/intake.ts'
import { Pipeline } from '../src/pipeline.ts'

test('新来源重下同旨关联累计额度，别的会话不借用旧任务', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-lineage-')), store = new Store(dir)
  try {
    const first = store.intake({ source: '1', sessionId: 's', cwd: '/project', text: '修复 缺陷' })
    store.save({ ...first, status: 'stopped', calls: 8, steps: 20, rejections: 3 }, 'stopped')
    const second = store.intake({ source: '2', sessionId: 's', cwd: '/project', text: '修复   缺陷' })
    assert.equal(second.lineage?.parentId, first.id)
    assert.equal(store.usage(second.id).calls, 8)
    assert.equal(store.usage(second.id).rejections, 3)
    assert.throws(() => store.intake({ source: '3', sessionId: 'other', cwd: '/project', text: '修复缺陷', relatedTaskId: first.id }), /来源会话/)
    assert.equal(store.list().length, 2)
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('通知失败留存重试时间，持久回执后送达，已阅不重复发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-notify-')), store = new Store(dir)
  try {
    const task = store.intake({ source: '1', sessionId: 's', text: '回答' })
    store.save({ ...task, status: 'delivered', delivery: { version: 'v', report: '真实交旨', at: 'now' },
      notification: { key: 'key', state: 'pending', at: 'now' } }, 'delivered')
    let count = 0
    const send = async () => { count++; if (count === 1) throw new Error('离线'); return 'session:seq' }
    const failed = await notifyDelivery(store, task.id, send, 1000)
    assert.equal(failed.notification?.state, 'pending')
    assert.equal(failed.notification?.lastError, '离线')
    await notifyDelivery(store, task.id, send, 1001)
    assert.equal(count, 1)
    const sent = await notifyDelivery(store, task.id, send, 3001)
    assert.equal(sent.notification?.state, 'sent')
    assert.equal(sent.notification?.receipt, 'session:seq')
    await notifyDelivery(store, task.id, send, 10_000)
    assert.equal(count, 2)
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('研究拒绝未授权重定向与无原文版本，保存实际来源哈希', async () => {
  const signal = AbortSignal.timeout(1000)
  await assert.rejects(researchSources(['https://docs.example/v'], undefined, signal), /授权来源/)
  await assert.rejects(researchSources(['https://nodejs.org/api'], { allowedOrigins: [] }, signal), /来源授权/)
  const config = { allowedOrigins: ['https://docs.example'], fetch: (async () =>
    new Response('SDK version 0.2.2-rc.1 supports cancel.', { headers: { 'content-type': 'text/plain' } })) as typeof fetch }
  const sources = await researchSources(['https://docs.example/v'], config, signal)
  assert.equal(sources[0]?.hash.length, 64)
  assert.equal(validateResearch({ claims: [{ sourceId: sources[0]!.id, quote: sources[0]!.body, version: '0.2.2-rc.1' }] }, sources).claims?.length, 1)
  assert.throws(() => validateResearch({ claims: [{ sourceId: sources[0]!.id, quote: 'SDK version 9.0 invented.', version: '9.0' }] }, sources), /正文或版本/)
  await assert.rejects(researchSources(['https://docs.example/v'], { ...config, fetch: (async () =>
    new Response('', { status: 302, headers: { location: 'https://private.example/secret' } })) as typeof fetch }, signal), /授权来源/)
})

test('默认公开技术来源无需配置，抓取不携带凭据且任意来源仍拒绝', async () => {
  const previous = globalThis.fetch
  let requests = 0
  globalThis.fetch = (async (url, options) => {
    assert.equal(String(url), 'https://nodejs.org/api/')
    assert.equal(options?.credentials, 'omit')
    assert.equal(options?.redirect, 'manual')
    requests++
    return new Response('Node.js version 24 API documentation', { headers: { 'content-type': 'text/plain' } })
  }) as typeof fetch
  try {
    const signal = new AbortController().signal
    const sources = await researchSources(['https://nodejs.org/api/'], undefined, signal)
    assert.equal(sources[0]!.hash.length, 64)
    await assert.rejects(researchSources(['https://unconfigured.example/'], undefined, signal), /授权来源/)
    assert.equal(requests, 1)
  } finally { globalThis.fetch = previous }
})

test('官方SDK会话通知刷盘失败后重试复用同一持久消息键', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-sdk-notify-')), store = new Store(dir)
  const session = Session.create(SessionId('source'))
  let flushed = 0
  const ctx = { sessionController: { resolveAgent: async () => ({ agent: { session } }) },
    parallel: async () => { if (++flushed === 1) throw new Error('刷盘失败') } } as unknown as Context
  try {
    const task = store.intake({ source: '1', sessionId: 'source', text: '回答' })
    const delivered = store.save({ ...task, status: 'delivered', delivery: { version: 'v', report: '交旨原文', at: 'now' } }, 'delivered')
    const send = harnessNotifier(ctx)
    await assert.rejects(send(delivered, 'stable-key'), /刷盘失败/)
    const receipt = await send(delivered, 'stable-key')
    assert.ok(receipt.startsWith('source:'))
    assert.equal(session.snapshotEvents().filter(e => e.type === 'user/message').length, 1)
    const message = session.snapshotEvents().find(e => e.type === 'user/message')
    assert.equal(message?.type === 'user/message' && message.data.source.kind, 'dsh-supernpc-delivery')
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('更名后识别旧来源交旨通知，复用原回执并继续刷盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'supernpc-legacy-notify-')), store = new Store(dir)
  const session = Session.create(SessionId('source'))
  let flushed = 0
  const ctx = { sessionController: { resolveAgent: async () => ({ agent: { session } }) },
    parallel: async () => { flushed++ } } as unknown as Context
  try {
    const task = store.intake({ source: '1', sessionId: 'source', text: '回答' })
    const delivered = store.save({ ...task, status: 'delivered', delivery: { version: 'v', report: '交旨原文', at: 'now' } }, 'delivered')
    const legacy = session.append('user/message', freezeMessage({
      role: 'user', id: MessageId('legacy-key'),
      source: { kind: 'dsh-onenpc-delivery', form: 'notice', summary: '旧交旨', key: 'legacy-key' },
      content: [{ type: 'text', text: '交旨原文' }],
    }), { surfaceOp: 'append' })
    const send = harnessNotifier(ctx)
    assert.equal(await send(delivered, 'legacy-key'), `${session.id}:${legacy.seq}`)
    assert.equal(await send(delivered, 'legacy-key'), `${session.id}:${legacy.seq}`)
    assert.equal(session.snapshotEvents().filter(e => e.type === 'user/message').length, 1)
    assert.equal(flushed, 2)
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('明确给定轻量计划跳过拆解调用，仍须独立原旨观察才交旨', async () => {
  const original = '回答版本号'
  const plan = { kind: 'answer', factors: { files: 0, domains: 1, risk: 'none', parallel: false }, scope: [], checks: [],
    acceptance: { original, criteriaVersion: 1, requirements: [{ id: 'req', text: original, start: 0, end: original.length }] },
    criteria: [{ id: 'ac', text: '明确版本号', requirementIds: ['req'], checkIds: [], observationIds: ['obs'] }],
    observations: [{ id: 'obs', text: '回答正文含版本号' }] }
  const parsed = parseIntake(`/npc --plan ${JSON.stringify({ text: original, plan })}`)!
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-light-plan-')), store = new Store(dir)
  const calls: string[] = []
  try {
    const task = store.intake({ ...parsed, source: 'plan', sessionId: 's' })
    const pipeline = new Pipeline(store, { async run(input) {
      calls.push(input.role)
      if (input.role === 'answer') return { childId: input.attemptId, output: '版本为0.2.2-rc.1' }
      return { childId: input.attemptId, output: '独立观察', structured: {
        version: input.version, verdict: 'pass', body: '正文明确含版本', intent: 'answer', coversOriginal: true, reasons: [],
        items: [{ id: 'ac', passed: true, evidence: [`artifact:${input.version}`, 'observation:obs'] }],
        observations: [{ id: 'obs', passed: true, output: '实际正文为版本为0.2.2-rc.1' }],
      } }
    } }, { allowedChecks: [] })
    await pipeline.run(task.id)
    assert.equal(store.get(task.id).status, 'delivered', store.get(task.id).stopReason)
    assert.deepEqual(calls, ['answer', 'review'])
    assert.ok(store.get(task.id).delivery?.manifest?.acceptance[0]?.evidence.includes('observation:obs'))
    assert.throws(() => store.intake({ ...parsed, source: 'bad', sessionId: 's', text: '另一个原旨' }), /原旨/)
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})
