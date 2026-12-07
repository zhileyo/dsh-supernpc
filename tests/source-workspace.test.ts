import test from 'node:test'
import assert from 'node:assert/strict'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { checkSourceWorkspace } from '../src/source-policy.ts'
import { fixtureAgent } from './fixture-permissions.ts'

test('非Git复制须整目录授权，局部文件授权不扩为目录，派发前同步重核策略', async () => {
  const signal = new AbortController().signal
  const source = fixtureAgent('source', '/tmp/source')
  await assert.rejects(checkSourceWorkspace(source as unknown as Agent, '/tmp/other', signal), /拒绝范围/)
  const recheck = await checkSourceWorkspace(source as unknown as Agent, '/tmp/source', signal)
  recheck()
  const policy = source.ctx.get('sandboxPolicy') as any
  policy.resolve = () => ({ mode: 'read-only', workspaceRoot: '/tmp/source' })
  assert.throws(recheck, /策略.*变化/)
  await assert.rejects(checkSourceWorkspace(source as unknown as Agent, '/tmp/source', signal), /read-only/)
})
