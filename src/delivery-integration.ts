import { DeliveryCoordinator, type DeliveryConfig, type DeliveryJournal,
  type DeliveryRequest, type ExternalDeliveryManifest, createGitCommitAdapter,
  type DeliveryAdapter, type DeliveryContext, type GitCommitDeliveryOptions, assertGitCommitTarget } from './delivery.ts'
import { capture, canonicalWorkspace, contains } from './evidence.ts'
import { verificationWorkspace, git, workspaceMode } from './workspace.ts'
import { isAbsolute, resolve } from 'node:path'

export interface FinalDeliveryInput extends DeliveryRequest {
  version: string
  workspaceMode?: 'git' | 'files'
}
export interface FinalDeliveryOptions {
  journal: DeliveryJournal
  /** 只能来自管理员宿主配置，不得从任务计划/模型结果读取。 */
  config: DeliveryConfig
  signal?: AbortSignal
  /** 停办/撤销任务只核对已派发动作，绝不创建 intent 或推进交付终态。 */
  reconcileOnly?: boolean
  /** 必须核对最新 Task/CAS、独立工作区租约、原成果 hash 及当前版本质量门。 */
  verify(): Promise<void>
  /** 用最新 Task 版本原子保存 externalDelivery；失败必须抛出，不能推进 delivered。 */
  persist(manifest: ExternalDeliveryManifest): Promise<void> | void
}

/** 在最终 deliver 前调用；异常或 canDeliver=false 均禁止推进终态和通知。 */
export async function beforeFinalDelivery(input: FinalDeliveryInput, options: FinalDeliveryOptions):
Promise<{ canDeliver: boolean; manifest: ExternalDeliveryManifest }> {
  const snapshot = structuredClone(input)
  if (snapshot.workspaceMode === 'files' && snapshot.actions.some(a => a.kind === 'commit')) {
    throw new Error('文件模式不适用 Git 提交，禁止 commit adapter')
  }
  const { journal, verify, persist, signal, reconcileOnly } = options
  const previousGuard = options.config.beforeAction
  const guard = async () => {
    signal?.throwIfAborted()
    await verify()
    signal?.throwIfAborted()
  }
  const coordinator = new DeliveryCoordinator(journal, { ...options.config,
    beforeAction: async c => {
      await guard()
      await previousGuard?.(c)
      await guard()
      const saved = journal.read(c.key)
      if (c.kind === 'commit' && saved?.state === 'succeeded') {
        const actual = await options.config.adapters?.commit?.reconcile(c, { signal: signal ?? new AbortController().signal, timeoutMs: options.config.timeoutMs ?? 30_000 })
        if (!actual || actual.status !== 'succeeded' || actual.key !== c.key || actual.externalId !== saved.outcome?.externalId) {
          throw new Error('缓存提交的独立交付副本或精确 HEAD 已失效，禁止重提交或交旨')
        }
        await guard()
      }
    } })
  journal.prepareRun(snapshot.version, snapshot)
  await guard()
  const manifest = await coordinator.run(snapshot, reconcileOnly ? 'reconcile' : 'execute', { signal })
  await guard()
  journal.saveManifest(snapshot.version, snapshot, manifest)
  await persist(structuredClone(manifest))
  signal?.throwIfAborted()
  return { canDeliver: !reconcileOnly && manifest.status !== 'stopped', manifest }
}

export interface IsolatedGitDeliveryOptions {
  journal: DeliveryJournal
  taskId: string
  artifactHash: string
  workspaceCwd: string
  sourceCwd: string
  root: string
  target: string
  paths: readonly string[]
  author: GitCommitDeliveryOptions['author']
}

/**
 * 由宿主为已验收的精确 task/hash 构造；未知仅对账持久副本，不重新分配或提交。
 * reserved 不能证明创建是否发生/完成（目录分配后 ready 落盘也可能失败）。
 * 此状态永久保守停办待人工核对；不猜测领用遗留目录、不新建、不清理现场。
 */
export function createIsolatedGitCommitAdapter(options: IsolatedGitDeliveryOptions): DeliveryAdapter {
  const { journal } = options
  const config = structuredClone({ taskId: options.taskId, artifactHash: options.artifactHash,
    workspaceCwd: options.workspaceCwd, sourceCwd: options.sourceCwd, root: options.root,
    target: options.target, paths: [...options.paths].sort(), author: options.author })
  const configuration = JSON.stringify(config)
  const reason = (e: unknown) => e instanceof Error ? e.message : String(e)
  async function validate(c: Readonly<DeliveryContext>) {
    if (c.kind !== 'commit' || c.taskId !== config.taskId || c.artifactHash !== config.artifactHash
      || c.target !== config.target || !isAbsolute(config.root) || resolve(config.root) !== config.root) throw new Error('交付副本精确任务/hash/target 合同不匹配')
    const source = await canonicalWorkspace(config.sourceCwd)
    const work = await canonicalWorkspace(config.workspaceCwd)
    if (await workspaceMode(source) !== 'git' || await workspaceMode(work) !== 'git') throw new Error('文件工作区不得使用 Git 提交适配器')
    if (source !== config.sourceCwd || work !== config.workspaceCwd || contains(source, work) || contains(work, source)
      || [source, work].some(path => contains(path, config.root) || contains(config.root, path))) throw new Error('交付副本须与来源及施工仓相互独立')
    await assertGitCommitTarget({ cwd: work, sourceCwd: source, paths: config.paths, author: config.author, target: config.target }, c)
    if ((await capture(work, config.paths, c.key)).hash !== c.artifactHash) throw new Error('施工成果 hash 与交付授权不匹配')
  }
  function adapter(c: Readonly<DeliveryContext>): DeliveryAdapter {
    const record = journal.readReplica(c.key)
    if (!record || record.configuration !== configuration || record.state !== 'ready'
      || !record.cwd || !contains(config.root, record.cwd) || record.cwd === config.root) {
      throw new Error('交付副本 reserved/身份未确认；禁止重新分配或重做')
    }
    return createGitCommitAdapter({ cwd: record.cwd, sourceCwd: config.workspaceCwd, paths: config.paths,
      author: config.author, target: config.target, base: record.base })
  }
  return {
    async execute(c) {
      try {
        await validate(c)
        const reservation = journal.reserveReplica(c.key, configuration)
        if (!reservation.fresh) throw new Error('既有副本只能 reconcile，不能 execute 重做')
        const copy = await verificationWorkspace(config.workspaceCwd, config.root)
        if ((await capture(copy.cwd, config.paths, c.key)).hash !== c.artifactHash) throw new Error('交付副本与授权成果 hash 不匹配')
        journal.readyReplica(c.key, configuration, copy.cwd, copy.base)
        return await adapter(c).execute(c)
      } catch (error) { return { key: c.key, status: 'unknown', evidence: reason(error) } }
    },
    async reconcile(c) {
      try {
        await validate(c)
        const result = await adapter(c).reconcile(c)
        if (result.status === 'succeeded') {
          const record = journal.readReplica(c.key)!
          if ((await git(record.cwd!, ['rev-parse', '--verify', 'HEAD'])).stdout.trim() !== result.externalId) {
            throw new Error('交付副本 HEAD 与精确提交凭据不匹配')
          }
        }
        return result
      } catch (error) { return { key: c.key, status: 'unknown', evidence: reason(error) } }
    },
  }
}
