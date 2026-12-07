import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { captureDelegatedPolicyOverrides, appendDelegatedPolicyOverrides } from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-tools'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { resolve, isAbsolute, join } from 'node:path'
import { contains } from './evidence.ts'
import { scopedFile, deletedFileHash } from './scoped-files.ts'
import { assertTaskWorkspace } from './workspace.ts'
import { Store } from './store.ts'
import type { Runner, RunInput, RunResult } from './pipeline.ts'
import type { Task, Attempt } from './domain.ts'
import { scopeRisk } from './domain.ts'
import { RecoveryJournal, readSavedResult, type RecoveryReconciliation } from './recovery.ts'
import { ExecutionControl, requestCancellation } from './execution-control.ts'
import { ExecutionTimeoutError, waitForExecution } from './execution-timeout.ts'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { capabilityProfile } from './capabilities.ts'
import { checkSourceChange, checkSourceWorkspace } from './source-policy.ts'
import { attachmentImageBlocks, validateAttachmentEvidence } from './attachments.ts'
import { criterionSchema, acceptanceSchema, observationSchema } from './acceptance.ts'
import { budgetStream, tokenLimit, type TokenBudgetOptions, type TokenRequestIdentity } from './token-budget.ts'
import { inspectProject } from './project-inspection.ts'
import { modelContract, draftSchemaFor } from './model-contract.ts'
export { capabilityProfile } from './capabilities.ts'

const planSchema: ObjectJsonSchema = {
  type: 'object', properties: {
    kind: { type: 'string', enum: ['answer', 'change'], description: 'answer 只回答不碰文件；change 要改文件' },
    factors: { type: 'object', properties: { files: { type: 'integer' }, domains: { type: 'integer' }, risk: { type: 'string', enum: ['none', 'environment', 'production', 'irreversible'] }, parallel: { type: 'boolean' } }, required: ['files', 'domains', 'risk', 'parallel'], additionalProperties: false },
    scope: { type: 'array', items: { type: 'string' }, description: '相对工作目录的文件或目录路径，如 "weather.html"；不要写说明文字' },
    criteria: { type: 'array', items: JSON.parse(JSON.stringify(criterionSchema)) },
    acceptance: JSON.parse(JSON.stringify(acceptanceSchema)),
    observations: { type: 'array', items: JSON.parse(JSON.stringify(observationSchema)) },
    proposal: { type: 'object', properties: { changes: { type: 'string' }, verification: { type: 'string' }, done: { type: 'string' } }, required: ['changes', 'verification', 'done'], additionalProperties: false },
    research: { type: 'object', properties: { question: { type: 'string' }, urls: { type: 'array', items: { type: 'string' } } }, required: ['question', 'urls'], additionalProperties: false },
    checks: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } }, required: ['id', 'command', 'args'], additionalProperties: false } },
    budget: { type: 'integer', description: '本轮最多改动几个文件，超出即封驳' },
    workItems: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, role: { type: 'string', enum: ['工部尚书', '户部尚书', '兵部尚书', '礼部尚书'] },
      scope: { type: 'array', items: { type: 'string' } }, criteria: { type: 'array', items: { type: 'string' } },
      dependsOn: { type: 'array', items: { type: 'string' } }, goal: { type: 'string' },
    }, required: ['id', 'role', 'scope', 'criteria', 'dependsOn', 'goal'], additionalProperties: false } },
  }, required: ['kind', 'factors', 'scope', 'criteria', 'checks', 'acceptance', 'observations'], additionalProperties: false,
}
const reviewSchema: ObjectJsonSchema = {
  type: 'object', properties: {
    intent: { type: 'string', enum: ['answer', 'change'], description: '从原旨核对任务类型，要求实际改文件必须 change' },
    coversOriginal: { type: 'boolean', description: '验收清单与成果是否覆盖全部原旨，遗漏不得通过' },
    version: { type: 'string', description: '逐字复制本次 version，不添加 artifact: 或 contract: 前缀' },
    verdict: { type: 'string', enum: ['pass', 'reject'] },
    body: { type: 'string', description: '按验收 id 保存完整逐项论证与评审正文；引用标识单独放 items[].evidence' },
    reasons: { type: 'array', items: { type: 'string' } },
    limitations: { type: 'array', items: { type: 'string' }, description: '明确列出未实际验证的场景及能力边界，模拟 DOM/网络不能作为真实浏览器或在线查询证据；无则空数组' },
    observations: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, passed: { type: 'boolean' }, output: { type: 'string' },
    }, required: ['id', 'passed', 'output'], additionalProperties: false } },
    items: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, passed: { type: 'boolean' },
      evidence: { type: 'array', items: { type: 'string' },
        description: '每个元素仅为本次合同的一个完整 artifact:/check:/observation: 引用，不拼接解释，不使用 contract:；论证放 body' },
    }, required: ['id', 'passed', 'evidence'], additionalProperties: false } },
  }, required: ['version', 'verdict', 'body', 'reasons', 'items', 'intent', 'coversOriginal'], additionalProperties: false,
}
const workSchema: ObjectJsonSchema = {
  type: 'object', properties: {
    status: { type: 'string', enum: ['progress', 'completed'], description: '仅当前派单：本项完成用 completed，整单后续由系统调度' },
    remaining: { type: 'array', items: { type: 'string' }, description: '仅本项未完成路径；本项完成为空，不列其他子项文件' },
    findings: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, kind: { type: 'string', enum: ['risk', 'follow-up'] },
      text: { type: 'string' }, state: { type: 'string', enum: ['open', 'resolved'] },
    }, required: ['id', 'kind', 'text', 'state'], additionalProperties: false } },
  }, required: ['status', 'remaining'], additionalProperties: false,
}
const researchSchema: ObjectJsonSchema = {
  type: 'object', properties: { claims: { type: 'array', items: { type: 'object', properties: {
    sourceId: { type: 'string' }, quote: { type: 'string' }, version: { type: 'string' },
  }, required: ['sourceId', 'quote', 'version'], additionalProperties: false } } },
  required: ['claims'], additionalProperties: false,
}
const knowledgeSchema: ObjectJsonSchema = {
  type: 'object', properties: { candidateId: { type: 'string' }, bodyHash: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'reject'] }, reason: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } } },
  required: ['candidateId', 'bodyHash', 'verdict', 'reason', 'evidence'], additionalProperties: false,
}
function schemaFor(role: string, contract?: string, correction = false, revision = false) {
  if (contract === modelContract && draftSchemaFor(role)) return draftSchemaFor(role, correction, revision)
  return role === 'plan' ? planSchema : role === 'work' ? workSchema
    : ['review', 'gate', 'audit'].includes(role) ? reviewSchema
    : role === 'research' ? researchSchema : role === 'knowledge' ? knowledgeSchema : undefined
}
export async function bounded<T>(run: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    return await Promise.race([run, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('宿主执行等待超时，须核对终止状态')), ms)
      cancel = () => reject(signal?.reason ?? new Error('旨意已叫停'))
      if (signal?.aborted) cancel()
      else signal?.addEventListener('abort', cancel, { once: true })
    })])
  } finally {
    clearTimeout(timer)
    if (cancel) signal?.removeEventListener('abort', cancel)
  }
}

/** 各调用创建新 spawn 上下文。权限来自宿主，插件进一步限制工具。 */
export class HarnessRunner implements Runner {
  readonly executionKind = 'harness' as const
  readonly outputContract = modelContract
  readonly writeEvidence = true
  private ctx: Context
  private store: Store
  private roots = new Map<string, AgentHandle>()
  private reserved = new Map<string, RunInput>()
  private journal: RecoveryJournal
  private control: ExecutionControl
  private budgetOptions: TokenBudgetOptions
  private budgetRequired = new Set<string>()
  private budgetBindings = new Map<string, { input: RunInput; identity: TokenRequestIdentity }>()
  private activity = new Map<string, () => void>()
  constructor(ctx: Context, store: Store, budgetOptions: TokenBudgetOptions = {}) {
    this.ctx = ctx; this.store = store
    this.budgetOptions = budgetOptions
    this.journal = new RecoveryJournal(store.directory)
    this.control = new ExecutionControl(join(store.directory, 'execution-control'))
    ctx.on('agent/created', async ({ agent }) => {
      const input = this.reserved.get(agent.id)
      if (!input) return
      this.installBoundary(agent, input)
    })
    ctx.on('llm/stream', (options, next) => {
      const binding = options.sessionId ? this.budgetBindings.get(options.sessionId) : undefined
      if (!binding) return next()
      binding.input.signal.throwIfAborted()
      const runner = this
      return (async function* () {
        await runner.assertImages(runner.store.get(binding.input.taskId), options.provider, options.model, binding.input.signal)
        for await (const chunk of budgetStream(runner.store.tokens, options, binding.identity, next, runner.budgetOptions, binding.input.signal)) {
          runner.activity.get(binding.identity.childId)?.()
          yield chunk
        }
      })()
    })
  }
  async authorizeWorkspace(input: { task: Task; source: string; mode: 'files'; signal: AbortSignal }): Promise<() => void> {
    input.signal.throwIfAborted()
    const source = await bounded(this.ctx.sessionController.resolveAgent(input.task.sessionId as SessionId), 45_000, input.signal)
    if ('error' in source) throw new Error('来源会话无法恢复，不能授权目录复制')
    return bounded(checkSourceWorkspace(source.agent, input.source, input.signal), 45_000, input.signal)
  }
  private async assertImages(task: Task, provider: string, model: string, signal: AbortSignal) {
    const images = validateAttachmentEvidence(task.attachments ?? []).filter(entry => entry.type === 'image')
    if (!images.length) return
    const metadata = await bounded(this.ctx.llm.resolveModelInfo(provider, model, signal), 45_000, signal)
    if (!metadata.inputModalities?.includes('image')) throw Object.assign(new Error('当前模型未确认图像输入能力，不能将图片降级为文字交旨'), { code: 'capability-unavailable' })
    if (!this.ctx.attachments?.readImage) throw new Error('宿主图像读取能力不可用')
    for (const image of images) {
      const stored = await bounded(this.ctx.attachments.readImage(image.ref, signal), 45_000, signal)
      if (!isDeepStrictEqual(stored.ref, image.ref)
        || createHash('sha256').update(stored.data).digest('hex') !== image.sha256) throw new Error('宿主图像引用与持久证据不一致')
    }
    signal.throwIfAborted()
  }
  private assertTokenReady(input: RunInput) {
    const snapshot = this.store.tokens.assertReady(input.taskId, tokenLimit(this.budgetOptions, input.taskId))
    if (snapshot.limit !== undefined) this.budgetRequired.add(input.taskId)
  }
  private assertTokenComplete(input: RunInput, executionRootId: string) {
    if (!this.budgetRequired.has(input.taskId)) return
    this.store.tokens.assertComplete({ taskId: input.taskId, attemptId: input.attemptId,
      childId: input.attemptId, executionRootId }, tokenLimit(this.budgetOptions, input.taskId))
  }
  private recoveryTokenResult(task: Task, attempt: Attempt, result?: RunResult) {
    if (result?.stopReason !== 'completed') return { result, detail: '' }
    try {
      this.store.tokens.assertComplete({ taskId: task.id, attemptId: attempt.id,
        childId: attempt.childId ?? attempt.id, executionRootId: task.rootId ?? '' },
      tokenLimit(this.budgetOptions, task.id))
      return { result, detail: '' }
    } catch (error) { return { result: undefined, detail: `；token 计量不满足交付门禁：${String(error)}` } }
  }
  private installBoundary(agent: Agent, input: RunInput) {
    const capabilities = capabilityProfile(input)
    input = { ...input, scope: [...capabilities.scope] }
    agent.ctx.on('agent/pre-step', async (_payload, next) => {
      input.signal.throwIfAborted(); this.assertTokenReady(input); input.onStep(); this.activity.get(agent.id)?.(); return next()
    })
    // 隐藏未授权的全局工具，防止模型看到 schema 后反复尝试被 guard 拒绝的操作。
    if (typeof agent.ctx.tools.definitions === 'function' && typeof agent.ctx.tools.restrict === 'function') {
      const allowed = [...capabilities.readtools, ...capabilities.worktools, ...capabilities.verificationtools,
        ...(capabilities.structuredOutput ? ['structured_output'] : [])]
      const denied = agent.ctx.tools.definitions().map(tool => tool.name).filter(name => !allowed.includes(name))
      if (denied.length) agent.ctx.tools.restrict({ deny: denied })
    }
    agent.ctx.tools.guard(exec => {
      if (input.signal.aborted) return '旨意已叫停'
      try { this.assertTokenReady(input) } catch (error) { return String(error) }
      const allowed = [...capabilities.readtools, ...capabilities.worktools, ...capabilities.verificationtools]
      if (exec.name === 'structured_output' && capabilities.structuredOutput || allowed.includes(exec.name)) {
        this.activity.get(agent.id)?.()
        return undefined
      }
      return `该角色未获工具授权：${exec.name}`
    })
    const output = {
      schema: { type: 'string' as const },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
    }
    if (capabilities.verificationtools.includes('npc_verify')) {
      const parameters: ObjectJsonSchema = {
        type: 'object', properties: { checkId: { type: 'string' }, rerunReason: { type: 'string' } }, required: ['checkId'], additionalProperties: false,
      }
      assertObjectJsonSchema(parameters)
      agent.ctx.tools.register({
        name: 'npc_verify',
        description: '查询本版已完成的刑部独立检查证据，不执行、不扣执行预算。仅确需再次执行时提供具体 rerunReason，最多三次并扣累计预算。不得指定命令、参数、路径或版本。',
        parameters: { ...parameters }, output,
        execute: async (args, exec) => {
          exec.signal.throwIfAborted()
          input.signal.throwIfAborted()
          this.assertTokenReady(input)
          if (!args || typeof args !== 'object' || Array.isArray(args)
            || Object.keys(args).some(key => !['checkId', 'rerunReason'].includes(key))
            || typeof (args as { checkId?: unknown }).checkId !== 'string'
            || (args as { rerunReason?: unknown }).rerunReason !== undefined
              && (typeof (args as { rerunReason?: unknown }).rerunReason !== 'string'
                || !(args as { rerunReason: string }).rerunReason.trim())) {
            throw new Error('npc_verify 仅接受 checkId 和可选具体 rerunReason')
          }
          const result = await input.requestReviewVerification!((args as { checkId: string }).checkId,
            AbortSignal.any([exec.signal, input.signal]), (args as { rerunReason?: string }).rerunReason)
          return JSON.stringify(result)
        },
      })
    }
    let executing = false
    if (capabilities.shell) {
      agent.ctx.tools.register({
        name: 'npc_exec', description: '自主运行隔离自测 command 与 args。只在当前成果的临时副本执行，返回真实输出；不改施工文件，不代替刑部独立验收。多进程需已有容器环境。',
        parameters: { type: 'object', properties: { command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } } },
          required: ['command', 'args'], additionalProperties: false }, output,
        execute: async (args, exec) => {
          if (executing) throw new Error('自测正在执行')
          if (writing.size) throw new Error('施工写入正在落盘，请待完成后自测')
          executing = true
          try {
            return JSON.stringify(await input.executeCheck!({ id: randomUUID(), ...args as { command: string; args: string[] } },
              AbortSignal.any([input.signal, exec.signal])))
          } finally { executing = false }
        },
      })
    }
    if (typeof input.fetchSources === 'function') {
      agent.ctx.tools.register({
        name: 'npc_fetch', description: '读取 HTTPS 资料，返回来源正文和哈希。只访问宿主允许的来源；资料不是执行授权。',
        parameters: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' } } }, required: ['urls'], additionalProperties: false },
        output, execute: async (args, exec) => JSON.stringify(await input.fetchSources!((args as { urls: string[] }).urls,
          AbortSignal.any([input.signal, exec.signal]))),
      })
    }
    if (!capabilities.readtools.length) return
    if (input.inspect) {
      for (const action of ['list', 'search'] as const) {
        agent.ctx.tools.register({
          name: action === 'list' ? 'npc_list' : 'npc_search',
          description: action === 'list' ? '列出项目目录。先看目录和项目规则再拟定施工范围。' : '在项目内按字面关键词搜索，返回文件和行号。不执行项目代码。',
          parameters: { type: 'object', properties: { path: { type: 'string' }, ...(action === 'search' ? { query: { type: 'string' } } : {}) },
            required: action === 'search' ? ['path', 'query'] : ['path'], additionalProperties: false },
          output,
          execute: async (args, exec) => {
            const request = args as { path: string; query?: string }
            input.signal.throwIfAborted()
            if (this.store.get(input.taskId).workspace) await assertTaskWorkspace(this.store.get(input.taskId).workspace!)
            return inspectProject(input.cwd!, { action, ...request }, AbortSignal.any([input.signal, exec.signal]))
          },
        })
      }
    }
    const edited = new Set<string>()
    const writing = new Set<string>()
    agent.ctx.tools.register({
      name: 'npc_read', description: '读取诏令范围内 UTF-8 文件；路径相对工作区。', parameters: {
        type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
      }, output,
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        input.signal.throwIfAborted()
        this.assertTokenReady(input)
        const path = (args as { path: string }).path
        if (input.inspect) {
          if (this.store.get(input.taskId).workspace) await assertTaskWorkspace(this.store.get(input.taskId).workspace!)
          return inspectProject(input.cwd!, { action: 'read', path }, AbortSignal.any([exec.signal, input.signal]))
        }
        await this.safeFile(input, path)
        this.assertTokenReady(input)
        const result = await scopedFile({ cwd: input.cwd!, path, scope: input.scope, action: 'read', signal: AbortSignal.any([exec.signal, input.signal]) })
        if (result.content === null) throw new Error('文件不存在')
        return result.content
      },
    })
    if (capabilities.readonly) return
    agent.ctx.tools.register({
      name: 'npc_delete', description: '删除诏令范围内普通文件，以正文和模式 CAS 留存原文及补偿合同。', parameters: {
        type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
      }, output,
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        input.signal.throwIfAborted()
        this.assertTokenReady(input)
        const { path } = args as { path: string }, key = resolve(input.cwd!, path)
        this.assertWriteRisk(input, path)
        if (executing) throw new Error('自测正在读取本版成果，请待自测结束后修改')
        if (writing.has(key)) throw new Error('同文件正在修改，请待前次落盘')
        const reserved = !edited.has(key)
        if (reserved && input.budget !== undefined && edited.size >= input.budget) throw new Error('本轮删除超出编辑预算')
        writing.add(key); edited.add(key)
        let recordId: string | undefined
        try {
          await this.safeFile(input, path)
          const signal = AbortSignal.any([exec.signal, input.signal])
          const previous = await scopedFile({ cwd: input.cwd!, path, scope: input.scope, action: 'read', signal })
          if (previous.content === null || previous.mode === undefined) throw new Error('删除目标不存在')
          this.assertTokenReady(input)
          const beforeHash = createHash('sha256').update(previous.content).digest('hex')
          recordId = randomUUID()
          const task = this.store.get(input.taskId)
          this.store.save({ ...task, writes: [...task.writes ?? [], { id: recordId, attemptId: input.attemptId,
            path, at: new Date().toISOString(), beforeHash, afterHash: deletedFileHash, state: 'intended',
            beforeContent: previous.content, beforeMode: previous.mode }] }, 'write-intended', path)
          const deleted = await scopedFile({ cwd: input.cwd!, path, scope: input.scope, action: 'delete',
            expectedHash: beforeHash, expectedMode: previous.mode, signal })
          if (deleted.content !== null || deleted.mode !== undefined) throw new Error('删除未取得可信缺失末态')
          const current = this.store.get(input.taskId)
          this.store.save({ ...current, writes: current.writes!.map(w => w.id === recordId ? { ...w, state: 'written', afterMode: null } : w) }, 'write-completed', path)
          return `已删除 ${path}`
        } catch (error) {
          if (reserved) edited.delete(key)
          if (recordId) {
            const current = this.store.get(input.taskId)
            this.store.save({ ...current, writes: current.writes!.map(w => w.id === recordId ? { ...w, state: 'unknown' } : w) }, 'write-error', path)
          }
          throw error
        } finally { writing.delete(key) }
      },
    })
    agent.ctx.tools.register({
      name: 'npc_write', description: '写入诏令范围内 UTF-8 文件；本轮超出编辑预算时拒绝写入，可分轮补做。不得提交、发布、修改其他文件。', parameters: {
        type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false,
      }, output,
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        input.signal.throwIfAborted()
        this.assertTokenReady(input)
        const { path, content } = args as { path: string; content: string }
        this.assertWriteRisk(input, path)
        if (executing) throw new Error('自测正在读取本版成果，请待自测结束后修改')
        if (Buffer.byteLength(content) > 1_000_000) throw new Error('文件超过容量')
        const key = resolve(input.cwd ?? '', path)
        if (writing.has(key)) throw new Error('同文件正在写入，请待前次落盘后重试')
        const reserved = !edited.has(key)
        if (reserved && input.budget !== undefined && edited.size >= input.budget) throw new Error(`本轮编辑预算 b_t=${input.budget} 已用尽：请将其余文件留到下一轮，未写入 ${path}`)
        // 在首个 await 前占位，避免并发工具调用穿过预算。
        edited.add(key)
        writing.add(key)
        let recordId: string | undefined
        try {
          await this.safeFile(input, path)
          const signal = AbortSignal.any([exec.signal, input.signal])
          const previous = await scopedFile({ cwd: input.cwd!, path, scope: input.scope, action: 'read', signal })
          this.assertTokenReady(input)
          const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
          recordId = randomUUID()
          const task = this.store.get(input.taskId)
          this.store.save({ ...task, writes: [...(task.writes ?? []), {
            id: recordId, attemptId: input.attemptId, path, at: new Date().toISOString(),
            beforeHash: previous.content === null ? null : hash(previous.content), afterHash: hash(content), state: 'intended',
            beforeContent: previous.content, beforeMode: previous.mode,
          }] }, 'write-intended', path)
          signal.throwIfAborted()
          const written = await scopedFile({ cwd: input.cwd!, path, scope: input.scope, action: 'write', content,
            expectedHash: previous.content === null ? null : hash(previous.content), expectedMode: previous.mode, signal })
          if (written.content !== content || !Number.isInteger(written.mode) || written.mode! < 0 || written.mode! > 0o777) throw new Error('写入未取得可信正文与模式末态')
          const current = this.store.get(input.taskId)
          this.store.save({ ...current, writes: current.writes!.map(w => w.id === recordId ? { ...w, state: 'written', afterMode: written.mode } : w) }, 'write-completed', path)
        } catch (error) {
          if (reserved) edited.delete(key)
          if (recordId) {
            const task = this.store.get(input.taskId)
            this.store.save({ ...task, writes: task.writes!.map(w => w.id === recordId ? { ...w, state: 'unknown' } : w) }, 'write-error', path)
          }
          throw error
        } finally { writing.delete(key) }
        return `已写入 ${path}`
      },
    })
  }
  private assertWriteRisk(input: RunInput, path: string) {
    const facts = scopeRisk([path])
    if (facts.some(f => f.risk === 'production' || f.risk === 'irreversible')) throw new Error('实际文件涉及生产或不可逆风险，文件工具未获授权')
  }
  private async safeFile(input: RunInput, path: string) {
    const task = this.store.get(input.taskId)
    if (task.workspace && (task.workspace.state !== 'ready' || input.cwd !== task.workspace.cwd)) throw new Error('工具工作目录不匹配本单独立工作区')
    if (task.workspace) await assertTaskWorkspace(task.workspace)
    if (!input.cwd || isAbsolute(path) || path.includes('\\') || path.split('/').some(p => p === '..' || p === '.git')
      || !input.scope.some(s => path === s || (s.endsWith('/') && path.startsWith(s)))) throw new Error('文件不在诏令范围内')
    const full = resolve(input.cwd, path)
    if (!contains(input.cwd, full)) throw new Error('文件越界')
    return full
  }
  async run(input: RunInput): Promise<RunResult> {
    const local = new AbortController()
    input = { ...input, signal: AbortSignal.any([input.signal, local.signal]) }
    input.signal.throwIfAborted()
    this.assertTokenReady(input)
    const attempt = this.store.get(input.taskId).attempts.find(a => a.id === input.attemptId)
    const schema = schemaFor(input.role, attempt?.outputContract, input.correctionOnly, attempt?.planRevision)
    if (schema) assertObjectJsonSchema(schema)
    const provider = this.ctx.subagents.getProvider('spawn')
    if (!provider?.capabilities.agentPreset || !provider.capabilities.outputSchema || provider.inheritsParentContext) throw new Error('宿主缺少独立 spawn/preset/schema 能力')
    let handle = this.roots.get(input.taskId)
    const task = this.store.get(input.taskId)
    if (task.rootState === 'unknown' || task.rootState === 'reserved') throw Object.assign(new Error('执行根创建状态未知，须核对后续办'), { unsettled: true })
    const source = await bounded(this.ctx.sessionController.resolveAgent(task.sessionId as SessionId), input.timeoutMs ?? 120_000, input.signal)
    input.signal.throwIfAborted()
    if ('error' in source) throw new Error('来源会话无法恢复')
    const configuredRoute = input.roleConfig?.model
    const childRoute = configuredRoute ?? source.agent.model.current()
    if (!childRoute) throw new Error('来源会话未选择有效模型')
    if (configuredRoute) {
      if (!provider.capabilities.agentOptions) throw new Error('宿主不支持角色独立模型配置')
      if (!this.ctx.llm.listProviders().some(p => p.id === configuredRoute.provider)) throw new Error('角色模型提供方不可用，请重新配置')
      await bounded(this.ctx.llm.resolveModelInfo(configuredRoute.provider, configuredRoute.model, input.signal), input.timeoutMs ?? 120_000, input.signal)
    }
    if (task.attachments?.some(entry => entry.type === 'image')) {
      const selectedRoute = childRoute
      if (!selectedRoute) throw new Error('来源会话未选择有效模型')
      await this.assertImages(task, selectedRoute.provider, selectedRoute.model, input.signal)
    }
    const initialPolicyCheck = await bounded(checkSourceChange(source.agent, input, task.cwd), input.timeoutMs ?? 120_000, input.signal)
    initialPolicyCheck()
    const delegatedPolicies = captureDelegatedPolicyOverrides(source.agent)
    if (!handle) {
      const route = childRoute
      if (!route) throw new Error('来源会话未选择有效模型')
      if (!this.ctx.llm.listProviders().some(p => p.id === route.provider)) {
        throw new Error(`来源会话模型提供方未注册：${route.provider}；请在来源会话重新选择可用模型，或在宿主模型设置中恢复该提供方后续办`)
      }
      const rootId = task.rootId ?? `npc-${task.id}`
      if (!task.rootId) this.store.save({ ...task, rootId, rootState: 'reserved' }, 'root-reserved', rootId)
      // 初始 agentOptions 不随空执行根持久化；恢复必须再次传入来源模型。
      // 创建新根的持久意图先于宿主调用，恢复沿用已记录身份。
      try {
        const setup = (_ctx: Context, agent: Agent) => appendDelegatedPolicyOverrides(agent.session, delegatedPolicies)
        handle = await bounded(task.rootId
          ? this.ctx.agents.resume({ resumeSessionId: rootId as SessionId, signal: input.signal, agentOptions: { ...route, maxTokens: 8000 }, setup })
          : this.ctx.agents.create({ sessionId: rootId as SessionId, signal: input.signal, meta: { cwd: task.cwd ?? source.agent.session?.header?.cwd, agentPreset: 'onenpc-empty' }, agentOptions: { ...route, maxTokens: 8000 }, setup }), input.timeoutMs ?? 120_000, input.signal)
      } catch (cause) {
        const current = this.store.get(input.taskId)
        this.store.save({ ...current, rootState: 'unknown' }, 'root-unknown')
        local.abort(cause)
        throw Object.assign(new Error('执行根创建或恢复未确认，须核对后续办', { cause }), { unsettled: true })
      }
      this.roots.set(input.taskId, handle)
      this.store.save({ ...this.store.get(input.taskId), rootId: handle.agent.id, rootState: 'ready' }, 'root-ready')
    }
    const dispatchPolicyCheck = await bounded(checkSourceChange(source.agent, input, task.cwd), input.timeoutMs ?? 120_000, input.signal)
    const childId = input.attemptId as SessionId
    const request = {
      parent: handle.agent, agentPreset: 'onenpc-empty', prompt: [{ type: 'text' as const, text: input.prompt }, ...attachmentImageBlocks(task.attachments ?? [])],
      cwd: input.cwd, outputSchema: schema, agentOptions: { ...childRoute, maxTokens: 8000 }, maxDepth: 1,
    }
    let confirmed = false
    const endpoint = await bounded(this.control.start(), input.timeoutMs ?? 10_000, input.signal)
    dispatchPolicyCheck()
    // Cached roots and resumed logs must not delegate a stale explicit override.
    appendDelegatedPolicyOverrides(handle.agent.session, captureDelegatedPolicyOverrides(source.agent))
    if (input.role === 'work') {
      const sourceMode = source.agent.ctx.get('sandboxPolicy')!.resolve({ session: source.agent.session }).mode
      const rootMode = handle.agent.ctx.get('sandboxPolicy')?.resolve({ session: handle.agent.session }).mode
      if (rootMode !== sourceMode) throw new Error('来源与执行根策略不一致，禁止 change；不猜测或扩展授权')
    }
    let binding: ReturnType<RecoveryJournal['begin']>
    try { binding = this.journal.begin(input, handle.agent.id, this.store.get(input.taskId).attempts.find(a => a.id === input.attemptId)) }
    catch (cause) { throw Object.assign(new Error('执行恢复记录创建失败，禁止重派', { cause }), { unsettled: true }) }
    try {
      this.reserved.set(childId, input)
      this.budgetBindings.set(childId, { input, identity: { taskId: input.taskId, attemptId: input.attemptId,
        childId, executionRootId: handle.agent.id } })
      const spec = {
        provider: 'spawn', label: `NPC ${input.role}`, childId,
        delivery: 'caller' as const, signal: input.signal,
        // rc.1 读取 request；rc.3/rc.5 读取顶层字段。一次派发同时提供两版契约，禁止失败后重派。
        ...request, request,
      }
      const pending = this.ctx.subagents.startActivation(spec).then(activation => {
        try { this.journal.accepted(binding, activation.childId, activation.messageId) }
        catch (error) {
          // 句柄身份无法归属时只清理该精确句柄，不写本单终止事实。
          void bounded(activation.dispose(), 10_000).catch(() => {})
          throw error
        }
        let disposal: Promise<void> | undefined
        let activationDisposed = false
        const releaseActivation = () => disposal ??= Promise.resolve().then(async () => {
          if (!activationDisposed) {
            await activation.dispose()
            activationDisposed = true
          }
        }).catch(error => {
          disposal = undefined
          throw error
        })
        const onDisposed = () => this.journal.disposed(binding)
        // SDK 释放与持久回调分开：落账失败可重试，正常收尾与取消仍共用一次释放。
        const dispose = async () => {
          await releaseActivation()
          onDisposed()
        }
        if (activation.messageId) {
          const identity = { taskId: input.taskId, attemptId: input.attemptId, rootId: handle.agent.id,
            childId: activation.childId, messageId: activation.messageId, epoch: randomUUID() }
          try {
            this.journal.control(binding, endpoint, identity)
            this.control.register(identity, releaseActivation, onDisposed)
          } catch (error) {
            void bounded(dispose(), 10_000).catch(() => {})
            throw error
          }
        }
        // 结果观察独立于等待和投影回调，超时之后到达仍可留档。
        const saved = activation.result.then(result => {
          if (result.stopReason === 'completed') this.assertTokenComplete(input, handle.agent.id)
          const recorded: RunResult = { childId: activation.childId, messageId: activation.messageId, rootId: handle.agent.id,
            output: result.output.filter(b => b.type === 'text').map(b => b.type === 'text' ? b.text : '').join('\n'),
            structured: result.structured, stopReason: result.stopReason, diagnostic: result.diagnostic }
          this.journal.output(binding, recorded)
          return recorded
        })
        void saved.catch(() => {})
        if (local.signal.aborted) void bounded(dispose(), 10_000).catch(() => {})
        return { activation, saved, dispose }
      })
      const { activation, saved, dispose } = await bounded(pending, input.timeoutMs ?? 120_000, input.signal).catch(cause => {
        throw Object.assign(new Error('子会话受理状态未知，禁止盲目重派', { cause }), { unsettled: true })
      })
      let resultFailure: unknown
      try {
        input.onAccepted({ childId: activation.childId, messageId: activation.messageId, rootId: handle.agent.id })
        const recorded = await waitForExecution(saved, {
          timeoutMs: input.timeoutMs ?? 900_000,
          idleTimeoutMs: input.idleTimeoutMs ?? 120_000,
          signal: input.signal,
          watch: touch => {
            this.activity.set(childId, touch)
            return () => { if (this.activity.get(childId) === touch) this.activity.delete(childId) }
          },
        })
        if (recorded.stopReason === 'completed') this.assertTokenComplete(input, handle.agent.id)
        input.onOutput(recorded)
        if (recorded.stopReason !== 'completed') throw Object.assign(
          new Error(`角色执行未完成：${recorded.stopReason}；${recorded.diagnostic ?? '宿主未提供诊断；请核对来源会话模型配置'}`),
          { code: ['error', 'interrupted'].includes(recorded.stopReason ?? '') ? 'execution-interrupted' : 'capability-unavailable' })
        return recorded
      } catch (error) {
        resultFailure = error
        throw error
      } finally {
        try {
          await bounded(dispose(), input.timeoutMs ?? 10_000)
          confirmed = true
          input.onTerminated?.()
          if (resultFailure instanceof ExecutionTimeoutError) resultFailure.message += '，本次执行已终止，可续办'
        }
        catch (cause) { throw Object.assign(new Error('子会话终止未确认，须人工核对后续办', { cause }), { unsettled: true }) }
      }
    } finally {
      local.abort(new Error('本次办差已结束或待核'))
      if (confirmed) this.reserved.delete(childId)
    }
  }
  /** 不 resume、不发 prompt；仅精确 dispose 的持久事实放行。 */
  async reconcile(task: Task, attempt: Attempt, signal: AbortSignal): Promise<RecoveryReconciliation> {
    let live = false
    let catalogFound = false
    try {
      signal.throwIfAborted()
      const current = this.store.get(task.id)
      const owned = current.attempts.find(a => a.id === attempt.id)
      if (!owned || JSON.stringify(owned) !== JSON.stringify(attempt) || current.rootId !== task.rootId
        || task.activeAttempt !== attempt.id || current.activeAttempt !== attempt.id) throw new Error('当前执行归属不匹配')
      const attemptSnapshot = JSON.stringify(owned)
      const rootId = current.rootId
      const cancellationSnapshot = JSON.stringify(current.cancellation)
      const cancelled = current.status === 'cancelled'
      const stillOwned = () => {
        signal.throwIfAborted()
        const latest = this.store.get(current.id)
        if (latest.activeAttempt !== owned.id || latest.rootId !== rootId
          || JSON.stringify(latest.attempts.find(a => a.id === owned.id)) !== attemptSnapshot
          || JSON.stringify(latest.cancellation) !== cancellationSnapshot || (latest.status === 'cancelled') !== cancelled) {
          throw new Error('等待期间执行归属或停止授权已变化')
        }
        return latest
      }
      const entry = this.journal.read(current, owned)
      if (entry?.disposed) {
        const checked = this.recoveryTokenResult(current, owned, entry.result)
        return { termination: 'confirmed', result: checked.result,
          evidence: 'activation-disposed',
          detail: `同一执行的精确 activation.dispose 已持久确认${checked.detail}` }
      }
      if ((current.cancellation?.attemptId === owned.id || current.status === 'cancelled') && entry?.control) {
        const receipt = await requestCancellation(entry.control.endpoint, entry.control.identity, signal)
        // RPC 只证明原 activation 的释放，不能为已换归属或撤销授权的当前执行放行。
        const settled = this.journal.read(stillOwned(), owned)
        if (receipt.termination === 'confirmed' && settled?.disposed) {
          const checked = this.recoveryTokenResult(current, owned, settled.result)
          return { termination: 'confirmed', result: checked.result, evidence: 'activation-disposed',
            detail: `原执行所有者已按完整激活身份取消并持久确认释放${checked.detail}` }
        }
      }
      if (this.ctx.sessionPersistence && !this.ctx.agents.get(attempt.childId as SessionId)) {
        const schema = schemaFor(attempt.role, attempt.outputContract, attempt.correctionOnly, attempt.planRevision)
        const exact = { ...owned, messageId: owned.messageId ?? entry?.messageId }
        const result = await bounded(readSavedResult(this.ctx.sessionPersistence, current, exact,
          AbortSignal.any([signal, AbortSignal.timeout(8000)]), schema), 8000, signal)
        stillOwned()
        if (result) {
          const checked = this.recoveryTokenResult(current, owned, result)
          return { termination: 'unknown', result: checked.result, evidence: 'session-completed',
            detail: `精确正文已完成，但原始日志不能证明 activation 及后代释放${checked.detail}` }
        }
      }
      if (attempt.childId) live = Boolean(this.ctx.agents.get(attempt.childId as SessionId))
      if (task.rootId && attempt.childId) {
        const children = await bounded(this.ctx.subagents.listDescendants(task.rootId as SessionId, signal), 8000, signal)
        stillOwned()
        catalogFound = children.some(child => child.kind === 'child' && child.parentId === task.rootId
          && child.depth === 1 && child.id === attempt.childId)
      }
      const checked = this.recoveryTokenResult(current, owned, entry?.result)
      return { termination: 'unknown', live, catalogFound, result: checked.result,
        detail: (live ? '宿主仍有此子会话；未证明该消息终止' : '冷态或 catalog 不能证明终止；完整结果和跨进程释放仍须核对') + checked.detail }
    } catch (error) {
      return { termination: 'unknown', live, catalogFound, detail: `只读对账未取得完整证据：${String(error)}` }
    }
  }
  async cancel(task: Task, attempt: Attempt, signal: AbortSignal): Promise<RecoveryReconciliation> {
    const current = this.store.get(task.id)
    const owned = current.attempts.find(a => a.id === current.activeAttempt)
    if (!owned || owned.id !== attempt.id || current.rootId !== task.rootId
      || task.activeAttempt !== owned.id || JSON.stringify(owned) !== JSON.stringify(attempt)
      || JSON.stringify(task.cancellation) !== JSON.stringify(current.cancellation)
      || current.cancellation?.attemptId !== owned.id) return { termination: 'unknown', detail: '没有当前精确执行的停止授权或归属已变化' }
    return this.reconcile(current, owned, signal)
  }
  async dispose() {
    await Promise.all([...this.roots.values()].map(h => bounded(h.dispose(), 10_000)))
    this.roots.clear()
    this.reserved.clear()
    await this.control.close()
  }
}
