import { isAbsolute, relative, resolve, sep } from 'node:path'

// Fake policy/FS for SDK lifecycle fixtures only, not evidence of real host authorization.
// Keep these services on source/root agents; workers retain their own tool restrictions.
export function fixtureAgent(id: string, cwd: string, route?: {
  provider: string; model: string; reasoningEffort?: string
}) {
  const policy = { mode: 'workspace-write' as const, workspaceRoot: resolve(cwd) }
  const events: { type: string; data: unknown }[] = []
  const session = {
    id, header: { id, cwd }, events,
    append(type: string, data: unknown) { events.push({ type, data }) },
  }
  const services = {
    sandboxPolicy: { resolve: () => policy, overrideOf: () => policy.mode },
    fs: {
      resolve: async (path: string, options?: { signal?: AbortSignal }) => {
        options?.signal?.throwIfAborted()
        return resolve(cwd, path)
      },
      contains(root: string, target: string) {
        const path = relative(root, target)
        return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
      },
    },
  }
  return {
    id, session,
    ctx: { get: (name: string) => services[name as keyof typeof services] },
    model: { current: () => route },
  }
}
