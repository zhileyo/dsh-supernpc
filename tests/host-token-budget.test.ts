import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { Store } from '../src/store.ts'
import { budgetStream, type TokenBudgetOptions } from '../src/token-budget.ts'
import { HarnessRunner } from '../src/host.ts'
import type { Context } from '@deepseek-ai/cordis'
import { fixtureAgent } from './fixture-permissions.ts'
import { RecoveryJournal } from '../src/recovery.ts'

const options: GenerateOptions = { provider: 'controlled', model: 'test', messages: [], maxTokens: 4 }
const budget: TokenBudgetOptions = {
  hardLimit: 10,
  boundRequest: { trust: 'host-trusted', provenance: 'admin:exact-route-bound',
    bound: () => ({ inputTokens: 2, maxOutputTokens: 4 }) },
  usage: { trust: 'host-trusted', provenance: 'admin:exact-route-usage', accepts: request => request.provider === 'controlled' },
}
const usage: StreamChunk = { type: 'usage', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } }
const finish: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'npc-token-stream-'))
  const store = new Store(dir)
  const task = store.intake({ source: 'request', text: 'test', sessionId: 'source' })
  const identity = { taskId: task.id, attemptId: 'a', childId: 'a', executionRootId: 'root' }
  return { store, task, identity, close() { store.close(); rmSync(dir, { recursive: true }) } }
}
async function consume(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('hard limit with missing/untrusted bound refuses before next, maxTokens is not a request bound', async () => {
  for (const config of [
    { ...budget, boundRequest: undefined },
    { ...budget, boundRequest: { ...budget.boundRequest!, trust: 'estimated' } },
    { ...budget, boundRequest: { ...budget.boundRequest!, bound: () => ({ inputTokens: 2, maxOutputTokens: 1 }) } },
  ]) {
    const f = fixture()
    let calls = 0
    try {
      await assert.rejects(consume(budgetStream(f.store.tokens, options, f.identity,
        () => { calls++; return (async function* () { yield usage; yield finish })() },
        config as TokenBudgetOptions)), /上界|可信/)
      assert.equal(calls, 0)
    } finally { f.close() }
  }
})

test('every actual request/retry reserves before next and settles before forwarding finish', async () => {
  const f = fixture()
  let calls = 0
  try {
    const next = () => {
      calls++
      assert.equal(f.store.tokens.snapshot(f.task.id).reserved, 6)
      return (async function* () { yield usage; yield finish })()
    }
    for (let i = 0; i < 2; i++) {
      for await (const chunk of budgetStream(f.store.tokens, options, f.identity, next, budget)) {
        if (chunk.type === 'finish') assert.equal(f.store.tokens.snapshot(f.task.id).reserved, 0)
      }
    }
    assert.equal(calls, 2)
    assert.equal(f.store.tokens.snapshot(f.task.id).used, 6)
    await assert.rejects(consume(budgetStream(f.store.tokens, options, f.identity, next, budget)), /预算/)
    assert.equal(calls, 2)
  } finally { f.close() }
})

test('missing usage, stream error, abort, conflicting totals and settlement failure retain unknown and suppress finish', async () => {
  for (const mode of ['missing', 'error', 'abort', 'conflict', 'settlement', 'untrusted', 'after-finish', 'early-return']) {
    const f = fixture()
    const controller = new AbortController()
    let finishes = 0
    try {
      if (mode === 'settlement') f.store.tokens.settle = () => { throw new Error('disk failure') }
      const next = () => (async function* () {
        if (mode !== 'missing') yield usage
        if (mode === 'error') throw new Error('transport')
        if (mode === 'abort') controller.abort()
        if (mode === 'conflict') yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 1 } } as StreamChunk
        yield finish
        if (mode === 'after-finish') throw new Error('late failure')
      })()
      if (mode === 'early-return') {
        const iterator = budgetStream(f.store.tokens, options, f.identity, next, budget)[Symbol.asyncIterator]()
        await iterator.next()
        await iterator.return?.()
      } else {
        await assert.rejects(async () => {
          for await (const chunk of budgetStream(f.store.tokens, { ...options, signal: controller.signal }, f.identity, next,
            mode === 'untrusted' ? { ...budget, usage: undefined } : budget)) if (chunk.type === 'finish') finishes++
        })
      }
      assert.equal(finishes, 0)
      assert.equal(f.store.tokens.snapshot(f.task.id).unknown, 1, mode)
      assert.equal(f.store.tokens.snapshot(f.task.id).reserved, 6, mode)
      await assert.rejects(consume(budgetStream(f.store.tokens, options, f.identity, next, budget)), /未知/)
    } finally { f.close() }
  }
})

test('HarnessRunner routes only exact owned child requests; unknown usage blocks tools, completed output and related dispatch', async () => {
  const f = fixture()
  const listeners = new Map<string, (...args: any[]) => any>()
  let guard!: (exec: { name: string }) => string | undefined
  let dispatches = 0
  let outputs = 0
  let nextCalls = 0
  let boundaryChecked = false
  const tools = new Map<string, any>()
  const source = fixtureAgent('source', f.store.directory, { provider: 'controlled', model: 'test' })
  const root = fixtureAgent('root', f.store.directory)
  const ctx = {
    on(name: string, callback: (...args: any[]) => any) { listeners.set(name, callback) },
    llm: { listProviders: () => [{ id: 'controlled' }] },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async (spec: any) => {
        dispatches++
        await listeners.get('agent/created')!({ agent: { id: spec.childId, ctx: {
          on() {}, tools: { guard(callback: typeof guard) { guard = callback }, register(tool: any) { tools.set(tool.name, tool) } },
        } } })
        const stream = listeners.get('llm/stream')!
        const next = () => { nextCalls++; return (async function* () { yield finish })() }
        await consume(stream({ ...options, sessionId: 'ordinary-session' }, next))
        assert.equal(f.store.tokens.snapshot(f.task.id).pending, 0)
        await assert.rejects(consume(stream({ ...options, sessionId: spec.childId }, next)), /可信.*计量/)
        assert.match(guard({ name: 'structured_output' })!, /未知/)
        await assert.rejects(tools.get('npc_write').execute({ path: 'a.txt', content: 'must not write' },
          { signal: new AbortController().signal }), /未知/)
        await assert.rejects(consume(stream({ ...options, sessionId: spec.childId }, next)), /未知/)
        boundaryChecked = true
        return { childId: spec.childId, messageId: 'message', dispose: async () => {},
          result: Promise.resolve({ output: [{ type: 'text', text: 'pretend completed' }], stopReason: 'completed' }) }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, f.store, budget)
  try {
    const input = { taskId: f.task.id, attemptId: 'a', role: 'work' as const, prompt: 'test',
      cwd: f.store.directory, scope: ['a.txt'],
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() { outputs++ } }
    await assert.rejects(runner.run(input), /未知/)
    assert.equal(boundaryChecked, true, 'SDK admission errors must not hide boundary test failures')
    assert.equal(outputs, 0)
    const cancelled = f.store.save({ ...f.store.get(f.task.id), status: 'cancelled' }, 'cancel')
    const related = f.store.intake({ source: 'retry', text: cancelled.text, sessionId: 'source', relatedTaskId: cancelled.id })
    await assert.rejects(runner.run({ ...input, taskId: related.id, attemptId: 'b' }), /未知/)
    assert.equal(dispatches, 1)
    assert.equal(nextCalls, 2, 'one unrelated call and one owned call; retry never calls next')
  } finally { await runner.dispose(); f.close() }
})

test('completed recovery log never substitutes for unknown token settlement; exact disposal remains confirmed', async () => {
  const f = fixture()
  const runner = new HarnessRunner({ on() {} } as unknown as Context, f.store, budget)
  try {
    const attempt = { id: 'a', childId: 'a', messageId: 'm', role: 'answer' as const,
      round: 1, input: 'test', startAt: new Date().toISOString(), state: 'unknown' as const }
    const task = f.store.save({ ...f.task, rootId: 'root', activeAttempt: 'a', attempts: [attempt] }, 'reserved')
    const journal = new RecoveryJournal(f.store.directory)
    const input = { taskId: task.id, attemptId: 'a', role: 'answer' as const, prompt: 'test', scope: [],
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {} }
    const binding = journal.begin(input, 'root', attempt)
    journal.accepted(binding, 'a', 'm')
    journal.output(binding, { childId: 'a', rootId: 'root', messageId: 'm', output: 'not trusted', stopReason: 'completed' })
    journal.disposed(binding)
    const reservation = f.store.tokens.reserve(f.identity, 'hash', 6, 10, 'admin:bound')
    f.store.tokens.unknown(reservation.id, 'transport interrupted')
    const receipt = await runner.reconcile(task, attempt, input.signal)
    assert.equal(receipt.termination, 'confirmed', 'token meter cannot change disposal fact')
    assert.equal(receipt.result, undefined)
    assert.match(receipt.detail!, /token|计量/)
  } finally { await runner.dispose(); f.close() }
})

test('owner abort during async bound blocks next even when SDK signal is absent', async () => {
  const f = fixture()
  const owner = new AbortController()
  let calls = 0
  try {
    await assert.rejects(consume(budgetStream(f.store.tokens, options, f.identity,
      () => { calls++; return (async function* () { yield usage; yield finish })() },
      { ...budget, boundRequest: { ...budget.boundRequest!, bound: async () => {
        owner.abort(new Error('owner cancelled'))
        return { inputTokens: 2, maxOutputTokens: 4 }
      } } }, owner.signal)), /owner cancelled/)
    assert.equal(calls, 0)
    assert.equal(f.store.tokens.snapshot(f.task.id).pending, 0)
  } finally { f.close() }
})
