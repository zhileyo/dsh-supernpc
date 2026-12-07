import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { HarnessRunner } from '../src/host.ts'
import { Store } from '../src/store.ts'
import { resolveAttachments } from '../src/attachments.ts'
import { fixtureAgent } from './fixture-permissions.ts'

test('真实SDK图片以原生块进入每次spawn，实际路由未知或文字模型拒绝且不派发', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'npc-host-image-'))
  const attachmentContext = new Context()
  const service = new LocalAttachmentStore(attachmentContext, { dshHome: dir })
  const store = new Store(join(dir, 'data'))
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64')
  const ref = await service.saveImage({ data, mediaType: 'image/png', name: 'pixel.png' })
  const message = { id: 'image', source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] }
  const evidence = await resolveAttachments(message, { sourceSessionId: 'source', service, readSourceMessage: async () => message })
  let modalities: string[] | undefined = ['text', 'image']
  let dispatches = 0
  let streamHook: any
  const route = { provider: 'p', model: 'vision' }
  const source = fixtureAgent('source', dir, route)
  const root = fixtureAgent('root', dir, route)
  const ctx = {
    on(name: string, callback: any) { if (name === 'llm/stream') streamHook = callback },
    attachments: service,
    llm: { listProviders: () => [{ id: 'p' }], resolveModelInfo: async (provider: string, model: string) => {
      assert.equal(provider, 'p')
      assert.equal(model, route.model)
      return { provider, id: model, inputModalities: modalities }
    } },
    sessionController: { resolveAgent: async () => ({ agent: source }) },
    agents: { create: async () => ({ agent: root, dispose: async () => {} }) },
    subagents: {
      getProvider: () => ({ capabilities: { agentPreset: true, outputSchema: true }, inheritsParentContext: false }),
      startActivation: async (spec: any) => {
        dispatches++
        assert.deepEqual(spec.prompt, [{ type: 'text', text: '读取图像' }, { type: 'image', attachment: ref }])
        assert.deepEqual(spec.request.prompt, spec.prompt)
        // A later request route must also be checked, even after successful admission.
        modalities = ['text']
        const stream = streamHook({ sessionId: spec.childId, ...route }, () => { assert.fail('文字路由不能调用模型') })
        await assert.rejects(async () => { for await (const _ of stream) {} }, /图像输入能力/)
        modalities = ['text', 'image']
        return { childId: spec.childId, messageId: `m-${dispatches}`, dispose: async () => {},
          result: Promise.resolve({ output: [{ type: 'text', text: '图像正文' }], stopReason: 'completed' }) }
      },
    },
  } as unknown as Context
  const runner = new HarnessRunner(ctx, store)
  try {
    const task = store.intake({ source: 'image-host', text: '读取图像', sessionId: 'source', attachments: evidence })
    const input = { taskId: task.id, attemptId: 'one', role: 'answer' as const, prompt: '读取图像', scope: [],
      signal: new AbortController().signal, onStep() {}, onAccepted() {}, onOutput() {} }
    for (const denied of [undefined, ['text']]) {
      modalities = denied
      await assert.rejects(runner.run(input), /图像输入能力/)
      assert.equal(dispatches, 0)
      assert.equal(store.get(task.id).rootId, undefined)
    }
    modalities = ['text', 'image']
    await runner.run(input)
    await runner.run({ ...input, attemptId: 'two' })
    assert.equal(dispatches, 2)
  } finally {
    await runner.dispose()
    store.close()
    await attachmentContext.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
