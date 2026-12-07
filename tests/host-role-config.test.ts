import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HarnessRunner } from '../src/host.ts'
import { Store } from '../src/store.ts'
import { fixtureAgent } from './fixture-permissions.ts'
import { officialRole } from '../src/role-config.ts'

test('角色选模传入真实spawn参数，复用根后跟随最新来源模型，缺能力拒绝派单', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'npc-host-role-'))
  const store = new Store(join(dir, 'data'))
  const sourceRoute = { provider: 'p', model: 'source' }
  const source = fixtureAgent('source', dir, sourceRoute)
  const root = fixtureAgent('root', dir, { provider: 'p', model: 'old-root' })
  let supportsOptions = true
  const selections: unknown[] = []
  const ctx = {
    on() {},
    llm: { listProviders: () => [{ id: 'p' }], resolveModelInfo: async (_provider: string, model: string) => ({ id: model }) },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true, agentOptions: supportsOptions }, inheritsParentContext: false }),
      startActivation: async (spec: any) => {
        selections.push(spec.agentOptions)
        assert.deepEqual(spec.request.agentOptions, spec.agentOptions)
        return { childId: spec.childId, messageId: `m-${selections.length}`, dispose: async () => {},
          result: Promise.resolve({ output: [{ type: 'text', text: '正文' }], stopReason: 'completed' }) }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'role', text: '回答', sessionId: 'source' })
    const input = { taskId: task.id, attemptId: 'one', role: 'answer' as const, prompt: '回答', scope: [],
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {} }
    const roleConfig = { ...officialRole('中书令'), model: { provider: 'p', model: 'custom' } }
    await runner.run({ ...input, roleConfig })
    sourceRoute.model = 'new-source'
    await runner.run({ ...input, attemptId: 'two' })
    assert.deepEqual(selections, [
      { provider: 'p', model: 'custom', maxTokens: 8000 },
      { provider: 'p', model: 'new-source', maxTokens: 8000 },
    ])
    supportsOptions = false
    await assert.rejects(runner.run({ ...input, attemptId: 'three', roleConfig }), /独立模型配置/)
    assert.equal(selections.length, 2)
  } finally {
    await runner.dispose()
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
