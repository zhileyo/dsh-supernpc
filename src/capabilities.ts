export interface CapabilityProfile {
  scope: readonly string[]
  readonly: boolean
  readtools: readonly string[]
  worktools: readonly string[]
  verificationtools: readonly string[]
  structuredOutput: boolean
  shell: boolean
  network: boolean
  dependencyInstall: false
  deletion: 'cas' | 'blocked'
}

/** 能力不从官衔推断；新增角色仅在此显式登记只读能力。 */
export function capabilityProfile(input: { role: string; cwd?: string; scope: readonly string[]; inspect?: boolean; correctionOnly?: boolean; executeCheck?: unknown; fetchSources?: unknown; requestReviewVerification?: unknown }): CapabilityProfile {
  const readers = ['review', 'gate', 'research', 'governance', 'audit', 'knowledge']
  const work = input.role === 'work' && !input.correctionOnly && !!input.cwd && input.scope.length > 0
  const inspect = Boolean(input.inspect && input.cwd && ['plan', 'work', ...readers].includes(input.role))
  const read = inspect || work || !!input.cwd && input.scope.length > 0 && readers.includes(input.role)
  return Object.freeze({
    scope: Object.freeze(read ? [...input.scope] : []),
    readonly: !work,
    readtools: Object.freeze([...(read ? ['npc_read', ...(inspect ? ['npc_list', 'npc_search'] : [])] : []),
      ...(typeof input.fetchSources === 'function' ? ['npc_fetch'] : [])]),
    worktools: Object.freeze(work ? ['npc_write', 'npc_delete', ...(typeof input.executeCheck === 'function' ? ['npc_exec'] : [])] : []),
    verificationtools: Object.freeze(input.role === 'review' && typeof input.requestReviewVerification === 'function' ? ['npc_verify'] : []),
    structuredOutput: ['plan', 'work', ...readers].includes(input.role),
    shell: work && typeof input.executeCheck === 'function', network: typeof input.fetchSources === 'function', dependencyInstall: false,
    deletion: work ? 'cas' : 'blocked',
  })
}
