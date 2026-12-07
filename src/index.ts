import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { Store } from './store.ts'
import { Pipeline } from './pipeline.ts'
import { HarnessRunner, bounded } from './host.ts'
import { consumeMentions, parseIntake } from './intake.ts'
import { statusNames, parseRequestedGrade } from './domain.ts'
import type { AllowedCheck } from './evidence.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { projectTask } from './view.ts'
import { BoardStore } from './board.ts'
import { KnowledgeRepository } from './knowledge.ts'
import type { PipelineOptions } from './pipeline.ts'
import { calendarInfo } from './calendar.ts'
import {
  FATE_EVENTS, COURT_ROSTER, courtMarkdown, courtView,
} from './court.ts'
import { CourtRuntime } from './court-runtime.ts'
import { collectMorning, morningView } from './morning.ts'
import { harnessNotifier } from './notification.ts'
import { savedKnowledgeReview } from './knowledge-review.ts'
import { resolveAttachments, type AttachmentResolutionOptions } from './attachments.ts'
import { officialRoles, officialRole, parseRoleFields, type RoleConfig } from './role-config.ts'

export const name = 'dsh-supernpc'
export const inject = ['commands', 'agents', 'subagents', 'tools', 'llm', 'sessionController', 'agentPresets']
export interface Config {
  /** allowedChecks 为兼容旧配置保留的可选验证环境，不再是命令白名单。 */
  dataDir?: string; allowedChecks?: AllowedCheck[]; maxCalls?: number; maxSteps?: number; sameDefectLimit?: number
  knowledgeApprovals?: { candidateId: string; userId: string; authorizationId: string; reason: string }[]
  delivery?: PipelineOptions['delivery']
  research?: PipelineOptions['research']
  tokenBudget?: PipelineOptions['tokenBudget']
  fileLeaseRoot?: string
  attachments?: Pick<AttachmentResolutionOptions, 'limits' | 'imageLimits' | 'pdfParser' | 'pdfLimits'>
}

export function apply(ctx: Context, config: Config = {}) {
  const store = new Store(config.dataDir ?? dshHomePath('onenpc', 'v3'))
  const board = new BoardStore(store.directory, { limits: { maxCalls: config.maxCalls ?? 16, maxSteps: config.maxSteps ?? 80 },
    tokenSnapshot: id => store.tokens.snapshot(id) })
  const knowledge = new KnowledgeRepository(store.directory, { resolveSpecialistReview: savedKnowledgeReview(store), authorizeUser: request =>
    request.action === 'approve' && (config.knowledgeApprovals ?? []).some(a => a.candidateId === request.candidateId
      && a.userId === request.userId && a.authorizationId === request.authorizationId && a.reason === request.reason) })
  const pipeline = new Pipeline(store, new HarnessRunner(ctx, store, config.tokenBudget), {
    allowedChecks: config.allowedChecks ?? [], maxCalls: config.maxCalls ?? 16, maxSteps: config.maxSteps ?? 80, knowledge, sameDefectLimit: config.sameDefectLimit, delivery: config.delivery,
    notifier: harnessNotifier(ctx),
    research: config.research,
    tokenBudget: config.tokenBudget, fileLeaseRoot: config.fileLeaseRoot,
  })
  const verificationIsolation = (config.allowedChecks ?? []).some(c => c.container)
    ? 'oci-configured' : process.platform === 'darwin' ? 'macos-seatbelt' : 'unavailable'
  const readSettings = async (agent: Agent) => {
    const sourceModel = agent.model.current() ?? null
    let model = false
    let modelWarning = ''
    try {
      if (!sourceModel) throw new Error('来源会话尚未选择模型')
      if (!ctx.llm.listProviders().some(p => p.id === sourceModel.provider)) throw new Error('来源模型提供方不可用')
      await bounded(ctx.llm.resolveModelInfo(sourceModel.provider, sourceModel.model, AbortSignal.timeout(5000)), 5000)
      model = true
    } catch (error) { modelWarning = error instanceof Error ? error.message : '模型目录不可用' }
    const spawn = ctx.subagents?.getProvider('spawn')
    const agents = Boolean(spawn?.capabilities.agentPreset && spawn.capabilities.outputSchema && !spawn.inheritsParentContext)
    return { cwd: agent.session.header.cwd ?? '', sourceModel, model, modelWarning, agents,
      checkedAt: new Date().toISOString(), isolation: 'independent-copy', verificationIsolation,
      autoCommit: false, maxCalls: config.maxCalls ?? 16, maxSteps: config.maxSteps ?? 80, allowedChecks: config.allowedChecks ?? [] }
  }
  const jobs = new Map<string, Promise<void>>()
  const auxiliary = new Set<Promise<unknown>>()
  const shutdown = new AbortController()
  let morningJob: Promise<ReturnType<typeof morningView>> | undefined
  const track = async <T>(run: () => Promise<T>): Promise<T> => {
    const job = run()
    auxiliary.add(job)
    try { return await job } finally { auxiliary.delete(job) }
  }
  let closing = false
  const schedule = (id: string) => {
    if (closing || jobs.has(id)) return
    const job = pipeline.run(id).catch(error => ctx.logger(name).error(error)).finally(() => jobs.delete(id))
    jobs.set(id, job)
  }
  void track(() => pipeline.recover()).catch(error => ctx.logger(name).error(error))
  const own = (agent: Agent, id: string) => {
    const task = store.get(id)
    if (task.sessionId !== agent.id) throw new Error('该会话无权操作此旨意')
    return task
  }
  /** 朝议与朝报共用：模型不可用时明确降级，绝不把模型错误当成奏对内容。 */
  const speak = async (sourceSessionId: string, system: string, prompt: string, maxTokens: number, cancellation?: AbortSignal, roleConfig?: RoleConfig) => {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(45_000), ...(cancellation ? [cancellation] : [])])
    // 朝议必须等待原 SDK 操作实际结束；不能用本地竞速解除在途所有权。
    const source = await ctx.sessionController.resolveAgent(sourceSessionId as SessionId)
    signal.throwIfAborted()
    if ('error' in source) throw new Error('当前会话无法恢复，无法借其模型奏对')
    const route = roleConfig?.model ?? source.agent.model.current()
    if (!route) throw new Error('当前会话未选择有效模型')
    if (!ctx.llm.listProviders().some(provider => provider.id === route.provider)) throw new Error(`模型提供方未注册：${route.provider}`)
    await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
    signal.throwIfAborted()
    let text = ''
    for await (const chunk of ctx.llm.stream({
      provider: route.provider, model: route.model,
      ...(!('reasoningEffort' in route) || route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      system, maxTokens,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
        throw new Error(chunk.reason.kind === 'aborted' ? '模型调用被中断' : `模型调用失败：${chunk.reason.failure.message}`)
      }
    }
    signal.throwIfAborted()
    return text.trim()
  }
  const courtRuntime = new CourtRuntime(store, request => speak(request.sourceSessionId, request.system,
    request.prompt, request.maxTokens, request.signal, request.config))
  const reply = (body: unknown) => ({ kind: 'success' as const, text: JSON.stringify(body) })
  /** 朝议页数据：规则层产出的场次 + 今日要务计数（按本会话旨意）与日历。 */
  const courtSnapshot = (agent: Agent) => {
    const counts: Record<string, number> = { queued: 0, running: 0, stopped: 0, delivered: 0 }
    for (const task of store.list()) if (task.sessionId === agent.id && task.status in counts) counts[task.status] += 1
    const state = store.courtRead()
    const view = courtView({ ...state, sessions: state.sessions.filter(s => s.sessionId === agent.id) })
    return { ...view, revision: state.revision, sourceSessionId: agent.id,
      roster: view.session?.roster ?? (view.session ? view.roster : courtRuntime.roster(agent.id)),
      configuredRoster: courtRuntime.roster(agent.id),
      calendar: calendarInfo(), duties: counts }
  }
  ctx.commands.register({
    name: 'npc', description: '下旨，自动组织施工、独立评审与交旨', input: { hint: '[角色] [--grade S0|S1|M|L|XL] 旨意' },
    handler: async ({ agent, rawInput, commandId }) => {
      try {
        const parsed = parseIntake(`/npc ${rawInput}`)!
        const task = store.intake({ source: `command:${agent.id}:${commandId}`, sessionId: agent.id, cwd: agent.session.header.cwd, ...parsed })
        schedule(task.id)
        return { kind: 'success', text: `已受理 ${task.id}。用 /npc-board show ${task.id} 查看回奏；缺能力时明确停办。` }
      } catch (e) { return { kind: 'error', text: String(e) } }
    },
  })
  // 同一官方命令面承载 UI，继承 gateway 的 agent 权限；不增设匿名 HTTP 写入口。
  ctx.commands.register({
    name: 'npc-board', description: '诏令簿、回奏、封存与办旨操作', input: { hint: 'list | show <id> | stop <id> | reconcile <id> | resume <id> | cancel <id> | archive <id> | export <id>' }, recordInput: false,
    handler: async ({ agent, rawInput, commandId }) => {
      try {
        const [action = 'list', id] = rawInput.trim().split(/\s+/)
        if (action === 'create') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s*/, ''))
          if (!payload || typeof payload.text !== 'string' || !payload.text.trim()
            || !officialRoles.some(r => r.id === payload.role)) throw new Error('旨意或承旨官无效')
          const parsed = parseIntake(`/npc ${payload.role} ${payload.text}`)!
          const requestedGrade = parseRequestedGrade(payload.requestedGrade)
          if (requestedGrade && parsed.requestedGrade && requestedGrade !== parsed.requestedGrade) throw new Error('下旨品级重复且不一致')
          const task = store.intake({ source: `board:${agent.id}:${commandId}`, sessionId: agent.id, cwd: agent.session.header.cwd,
            ...parsed, ...(requestedGrade ? { requestedGrade } : {}) })
          schedule(task.id)
          return { kind: 'success', text: `已受理 ${task.id}` }
        }
        const payloadOf = () => JSON.parse(rawInput.trim().replace(/^\S+\s*/, '') || '{}') as { cursor?: string; limit?: number }
        if (action === 'role-config' || action === 'save-role-config') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s*/, '') || '{}')
          if (!payload || typeof payload.roleId !== 'string') throw new Error('角色配置参数无效')
          officialRole(payload.roleId)
          if (action === 'save-role-config') {
            if (closing) throw new Error('宿主正在关闭')
            const fields = payload.fields === null ? null : parseRoleFields(payload.fields)
            if (fields?.model) {
              const route = fields.model
              if (!ctx.llm.listProviders().some(p => p.id === route.provider)) throw new Error('模型提供方不可用')
              const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(15_000)])
              await bounded(ctx.llm.resolveModelInfo(route.provider, route.model, signal), 15_000, signal)
            }
            return reply({ config: store.roleWrite(agent.id, payload.roleId, fields, payload.expectedRevision) })
          }
          const models: { provider: string; id: string; name: string }[] = []
          const warnings: string[] = []
          await Promise.all(ctx.llm.listProviders().map(async provider => {
            try {
              const catalog = await bounded(ctx.llm.listModels(provider.id), 5000, shutdown.signal)
              for (const model of catalog) models.push({ provider: provider.id, id: model.id,
                name: `${provider.name || provider.id} · ${model.id}` })
            } catch { warnings.push(`${provider.name || provider.id} 的模型目录暂不可读`) }
          }))
          return reply({ config: store.roleRead(agent.id, payload.roleId), official: officialRole(payload.roleId),
            sessionId: agent.id, sourceModel: agent.model.current() ?? null, models, warnings })
        }
        if (action === 'metrics') {
          const options = JSON.parse(rawInput.trim().replace(/^\S+\s*/, '') || '{}') as { from?: string; to?: string }
          if (!options || Array.isArray(options) || typeof options !== 'object'
            || Object.keys(options).some(key => !['from', 'to'].includes(key))) throw new Error('成效查询只接受受理时间窗口')
          return reply(board.metrics(agent.id, options))
        }
        if (action === 'summaries') return reply(board.list(agent.id, payloadOf()))
        if (action === 'changes') return reply(board.changes(agent.id, payloadOf()))
        if (action === 'detail') return reply(board.detail(agent.id, id))
        if (action === 'audit') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s+\S+\s*/, '') || '{}')
          return reply(board.audit(agent.id, id, payload))
        }
        if (action === 'context') return reply({
          court: courtSnapshot(agent), morning: morningView(store.morningRead()),
          roles: officialRoles.map(r => store.roleRead(agent.id, r.id)),
          settings: await readSettings(agent),
        })
        if (action === 'list') return { kind: 'success', text: JSON.stringify(store.list().filter(t => t.sessionId === agent.id)) }
        if (action === 'snapshot') {
          const tasks = store.list().filter(t => t.sessionId === agent.id)
            .map(t => projectTask(t, store.events(t.id), { maxCalls: config.maxCalls ?? 16, maxSteps: config.maxSteps ?? 80 }, store.tokens.snapshot(t.id)))
          return reply({
            tasks, audit: tasks.flatMap(t => t.audit).sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
            court: courtSnapshot(agent), morning: morningView(store.morningRead()),
            settings: await readSettings(agent),
          })
        }
        const task = own(agent, id)
        if (action === 'show') return { kind: 'success', text: JSON.stringify({ ...task, displayStatus: statusNames[task.status], events: store.events(id) }) }
        if (action === 'export') return { kind: 'success', text: JSON.stringify(store.export(id)) }
        if (action === 'stop' || action === 'cancel') await pipeline.stop(id, action === 'cancel')
        else if (action === 'reconcile') await pipeline.reconcile(id)
        else if (action === 'criteria') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s+\S+\s*/, '')) as { criteria: unknown; reason: string }
          pipeline.updateCriteria(id, payload.criteria, payload.reason)
        }
        else if (action === 'budget') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s+\S+\s*/, '')) as { maxCalls: number; maxSteps: number; reason: string }
          pipeline.expandBudget(id, payload.maxCalls, payload.maxSteps, payload.reason)
        }
        else if (action === 'grade') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s+\S+\s*/, '')) as Omit<import('./grade-governance.ts').GradeDecision, 'sessionId'>
          pipeline.updateGrade(id, { ...payload, sessionId: agent.id })
        }
        else if (action === 'observed') {
          if (task.notification && task.notification.state !== 'observed') store.save({ ...task, notification: { ...task.notification, state: 'observed' } }, 'delivery-observed', task.notification.key)
        }
        else if (action === 'notify') await pipeline.retryNotification(id)
        else if (action === 'revise') {
          const payload = JSON.parse(rawInput.trim().replace(/^\S+\s+\S+\s*/, '')) as { plan: unknown; reason: string; evidence: import('./governance.ts').RevisionEvidence[] }
          const job = pipeline.revise(id, payload.plan, payload.reason, payload.evidence).catch(error => ctx.logger(name).error(error)).finally(() => jobs.delete(id))
          jobs.set(id, job)
        }
        else if (action === 'resume') {
          const job = pipeline.resume(id).catch(error => ctx.logger(name).error(error)).finally(() => jobs.delete(id))
          jobs.set(id, job)
        }
        else if (action === 'archive') store.save({ ...task, archived: !task.archived }, 'archive')
        else throw new Error('不支持的办旨操作')
        return { kind: 'success', text: JSON.stringify(store.get(id)) }
      } catch (e) { return { kind: 'error', text: String(e) } }
    },
  })
  ctx.commands.register({
    name: 'npc-knowledge', description: '经验候选、独立审查、检索与复发记录', recordInput: false,
    input: { hint: 'list <task-id> {...} | propose <task-id> {...} | review <candidate-id> | approve <candidate-id> | get <candidate-id> | search <task-id>' },
    handler: async ({ agent, rawInput }) => {
      try {
        const [action, id] = rawInput.trim().split(/\s+/)
        const payload = () => JSON.parse(rawInput.trim().replace(/^\S+\s+\S+\s*/, '') || '{}')
        if (action === 'list') {
          own(agent, id)
          const page = knowledge.listForTask(id, payload())
          return reply({ ...page, items: page.items.map(candidate => ({ ...candidate,
            canApprove: (config.knowledgeApprovals ?? []).some(a => a.candidateId === candidate.id) })) })
        }
        if (action === 'search') {
          const task = own(agent, id)
          return reply(knowledge.search({ taskId: id, round: task.round, scope: (await import('./governance.ts')).defectFingerprint(task.cwd ?? 'answer'), text: task.text }))
        }
        if (action === 'propose') {
          const task = own(agent, id), fields = payload()
          const negative = task.negative.find(n => n.round === fields.round)
          if (!negative) throw new Error('候选缺少已保存负证据')
          const { knowledgeFingerprint } = await import('./knowledge.ts')
          const { defectFingerprint } = await import('./governance.ts')
          const source = { taskId: id, round: negative.round, negativeFingerprint: knowledgeFingerprint(negative.reason) }
          knowledge.recordNegative({ ...source, scope: defectFingerprint(task.cwd ?? 'answer'), defectFingerprint: defectFingerprint(negative.reason), body: negative.reason })
          return reply(knowledge.propose({ source, submittedBy: `source:${agent.id}`,
            scenario: fields.scenario, failure: fields.failure, cause: fields.cause, solution: fields.solution, conditions: fields.conditions, keywords: fields.keywords }))
        }
        const candidate = knowledge.get(id)
        own(agent, candidate.source.taskId)
        if (action === 'get') return reply(candidate)
        if (action === 'review') {
          return reply(await track(() => pipeline.reviewKnowledge(id)))
        }
        if (action === 'approve') {
          const approval = config.knowledgeApprovals?.find(a => a.candidateId === id)
          if (!approval) throw new Error('缺少宿主明确配置的候选批准授权')
          return reply(knowledge.approve(id, { userId: approval.userId, authorizationId: approval.authorizationId, reason: approval.reason }))
        }
        throw new Error('不支持的经验操作')
      } catch (e) { return { kind: 'error', text: String(e) } }
    },
  })
  // 手动奏对与后台议事共用原调用所有者，页面只发命令和读取台账。
  ctx.commands.register({
    name: 'npc-court', description: '朝堂议政：开殿、逐官奏对、上谕与散朝纪要', recordInput: false,
    input: { hint: 'start {"title":"…"} | advance | auto | cancel | say {"text":"…"} | conclude | markdown' },
    handler: async ({ agent, rawInput }) => track(async () => {
      try {
        if (closing) throw new Error('宿主正在关闭，请稍后再议')
        const trimmed = rawInput.trim()
        const space = trimmed.indexOf(' ')
        const action = (space < 0 ? trimmed : trimmed.slice(0, space)) || 'view'
        const raw = space < 0 ? '' : trimmed.slice(space + 1).trim()
        const payload = raw ? JSON.parse(raw) as Record<string, unknown> : {}
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('朝议参数必须为对象')
        if (payload.sessionId !== undefined && typeof payload.sessionId !== 'string') throw new Error('朝议场次标识无效')
        if (action === 'view') {
          if (payload.sessionId === undefined) return reply({ court: courtSnapshot(agent) })
          const session = courtRuntime.get(agent.id, payload.sessionId as string)
          return reply({ session: { ...session, roster: session.roster ?? COURT_ROSTER } })
        }
        if (action === 'fate') return reply({ fate: FATE_EVENTS[Math.floor(Math.random() * FATE_EVENTS.length)] })
        if (action === 'start') {
          courtRuntime.start(agent.id, payload)
          return reply({ court: courtSnapshot(agent) })
        }
        const session = courtRuntime.get(agent.id, payload.sessionId as string | undefined)
        if (action === 'cancel') return reply({ cancelled: courtRuntime.cancel(agent.id, session.id), court: courtSnapshot(agent) })
        if (action === 'auto') {
          courtRuntime.auto(agent.id, session.id)
          return reply({ court: courtSnapshot(agent) })
        }
        if (action === 'say') {
          courtRuntime.say(agent.id, session.id, payload.text)
          return reply({ court: courtSnapshot(agent) })
        }
        if (action === 'advance') {
          await courtRuntime.advance(agent.id, session.id)
          return reply({ court: courtSnapshot(agent) })
        }
        if (action === 'conclude') {
          await courtRuntime.conclude(agent.id, session.id)
          return reply({ court: courtSnapshot(agent), summary: courtRuntime.get(agent.id, session.id).summary })
        }
        if (action === 'markdown') return reply({ markdown: courtMarkdown(session) })
        throw new Error('不支持的朝议操作')
      } catch (e) { return { kind: 'error', text: String(e) } }
    }),
  })
  // 天下要闻：采集是显式动作，面板只读缓存；源健康表随结果一起回。
  ctx.commands.register({
    name: 'npc-morning', description: '天下要闻：采集朝报与查看缓存', recordInput: false,
    input: { hint: 'view | refresh' },
    handler: async ({ rawInput }) => track(async () => {
      try {
        if (closing) throw new Error('宿主正在关闭，请稍后再采集')
        const action = rawInput.trim() || 'view'
        if (action === 'refresh') {
          if (!morningJob) {
            morningJob = (async () => {
              const data = await collectMorning({ signal: shutdown.signal })
              store.morningWrite(data)
              return morningView(store.morningRead())
            })().finally(() => { morningJob = undefined })
          }
          return reply({ morning: await morningJob })
        }
        if (action === 'view' || action === 'list') return reply({ morning: morningView(store.morningRead()) })
        throw new Error('不支持的朝报操作')
      } catch (e) { return { kind: 'error', text: String(e) } }
    }),
  })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const retained = await consumeMentions(decision.messages, async (message, parsed) => {
      const task = store.intake({ source: `mention:${agent.id}:${message.id}`, sessionId: agent.id, cwd: agent.session.header.cwd, ...parsed })
      schedule(task.id)
    }, message => resolveAttachments(message, {
      ...config.attachments,
      sourceSessionId: agent.id,
      service: ctx.attachments,
      signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(45_000)]),
      readSourceMessage: async (sessionId, messageId, signal) => {
        signal?.throwIfAborted()
        if (sessionId !== agent.id || agent.session.id !== agent.id) return undefined
        const saved = agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.id === messageId)
        return saved?.type === 'user/message' ? saved.data : undefined
      },
    }))
    if (retained.length === decision.messages.length) return decision
    return retained.length ? { ...decision, messages: retained as typeof messages } : { kind: 'reject' }
  })
  for (const task of store.list()) if (task.status === 'queued') schedule(task.id)
  let notificationBusy = false
  const notificationTimer = setInterval(() => {
    if (closing || notificationBusy) return
    notificationBusy = true
    void track(async () => {
      for (const task of store.list()) if (task.notification?.state === 'pending') await pipeline.retryNotification(task.id)
    }).catch(error => ctx.logger(name).error(error)).finally(() => { notificationBusy = false })
  }, 10_000)
  notificationTimer.unref()
  ctx.effect(() => async () => {
    closing = true
    clearInterval(notificationTimer)
    courtRuntime.close()
    shutdown.abort()
    await pipeline.dispose()
    await Promise.allSettled(jobs.values())
    await Promise.allSettled(auxiliary)
    board.close()
    knowledge.close()
    store.close()
  })
}
