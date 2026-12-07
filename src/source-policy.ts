import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-fs'
import { isAbsolute, resolve } from 'node:path'
import type { RunInput } from './pipeline.ts'

/** Copying a document directory requires an explicit grant for the whole source root. */
export async function checkSourceWorkspace(source: Agent, cwd: string, signal: AbortSignal): Promise<() => void> {
  return checkSourceChange(source, { role: 'work', scope: ['.'], signal } as RunInput, cwd)
}

/** Validate source-world effects, not the writable location of an isolated copy. */
export async function checkSourceChange(source: Agent, input: RunInput, cwd?: string): Promise<() => void> {
  if (input.role !== 'work') return () => {}
  const service = source.ctx.get('sandboxPolicy')
  if (!service) throw Object.assign(new Error('来源缺少官方 sandboxPolicy，不能确认 change 授权'), { code: 'capability-unavailable' })
  const policy = service.resolve({ session: source.session })
  if (policy.mode === 'read-only') throw Object.assign(new Error('来源策略 read-only 拒绝 change，独立工作区不构成写授权'), { code: 'authorization-required' })
  if (policy.mode !== 'workspace-write' && policy.mode !== 'danger-full-access') throw new Error('来源策略模式无法确认，禁止 change')
  const fingerprint = JSON.stringify(policy)
  if (policy.mode === 'workspace-write') {
    const fs = source.ctx.get('fs')
    const base = cwd ?? source.session.header.cwd
    if (!fs || !base || !isAbsolute(base) || !input.scope.length) throw new Error('来源 change 缺少可核对的文件范围或官方文件服务')
    // Only explicit source roots qualify here; SDK ambient temp access is not a task grant.
    const roots = await Promise.all([policy.workspaceRoot, ...policy.additionalWritableRoots ?? []]
      .map(path => fs.resolve(path, { signal: input.signal })))
    for (const path of input.scope) {
      if (!path || isAbsolute(path) || path.includes('\\') || path.split('/').includes('..')) throw new Error('来源 change 文件范围无法确认')
      const target = await fs.resolve(resolve(base, path), { signal: input.signal })
      if (!roots.some(root => fs.contains(root, target))) throw Object.assign(new Error(`来源 workspace-write 拒绝范围：${path}`), { code: 'authorization-required' })
    }
  }
  // The caller invokes this synchronously at dispatch, after all intervening awaits.
  return () => {
    input.signal.throwIfAborted()
    const current = source.ctx.get('sandboxPolicy')?.resolve({ session: source.session })
    if (JSON.stringify(current) !== fingerprint) {
      throw Object.assign(new Error('来源策略在派发前变化，禁止 change；须按当前权限重新核对'), { code: 'authorization-required' })
    }
  }
}
