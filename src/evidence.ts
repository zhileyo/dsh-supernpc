import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, relative, isAbsolute, sep, basename } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Artifact, Check, CheckSpec, Task } from './domain.ts'
import { git, gitBase, gitArtifactBase, workspaceMode, verificationTreeHash, verificationWorkspace } from './workspace.ts'
import { captureFiles, fileOriginals, fileWorkspaceAt } from './file-workspace.ts'
import { assertIsolationAvailable, assertProcessIsolation, runIsolated } from './isolation.ts'
import { runContainer } from './container.ts'
import type { ContainerRuntime, ContainerReference, ContainerExec } from './container.ts'
import { inlineChildProcess, needsProcessSupervisor } from './check-policy.ts'
import { deletedFileHash } from './scoped-files.ts'
import { checkDependencyReceipt, reusableValidationRecords, validateDependencyContract } from './check-reuse.ts'
import type { CheckDependencyContract, ReusableCheck } from './check-reuse.ts'

/** 兼容旧配置名：精确匹配可选环境，不限制计划拟定其他检查。 */
export interface AllowedCheck { command: string; args: string[]; allowModifiedInputs?: boolean; readPaths?: string[]
  dependencies?: CheckDependencyContract
  container?: { runtime: ContainerRuntime; executable: string } }
export function contains(parent: string, child: string): boolean {
  const part = relative(parent, child)
  return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part))
}
export async function canonicalWorkspace(cwd?: string): Promise<string> {
  if (!cwd || !isAbsolute(cwd)) throw new Error('修改旨意缺少宿主工作目录：请在项目设置里选定工作区')
  const path = await realpath(cwd)
  await workspaceMode(path)
  return path
}
export async function preflight(cwd: string) {
  await workspaceMode(cwd)
}
export function assertChecks(specs: CheckSpec[], allowed: readonly AllowedCheck[]) {
  for (const spec of specs) {
    const authorization = allowed.find(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args))
    if (authorization) validateDependencyContract(authorization)
    if (allowed.filter(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args)).length > 1
      && allowed.some(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args) && a.dependencies !== undefined)) {
      throw new Error('检查依赖授权重复，无法确定固定合同')
    }
    if (authorization?.container) {
      if (!isAbsolute(authorization.container.executable)) throw new Error('容器验证入口须为绝对路径')
    } else if (inlineChildProcess(spec.args)) {
      throw Object.assign(new Error(`检查 ${spec.id} 的内联代码使用 child_process，当前没有此命令的可信容器配置。请保持原验收要求，改为同进程直接调用 CLI/run 或单进程测试；不得裸跑或豁免检查。`), { code: 'capability-unavailable' })
    } else if (needsProcessSupervisor(spec.command, spec.args)) {
      assertProcessIsolation({ processes: 'multiple' })
    }
  }
}
/** 显式配置的可信验证器保持载体保护；任务自行拟定的检查仍经隔离和独立复核。 */
export function assertVerificationInputs(cwd: string, specs: CheckSpec[], artifact: Artifact, allowed: readonly AllowedCheck[]) {
  for (const spec of specs) {
    const authorization = allowed.find(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args))
    if (!authorization || authorization.allowModifiedInputs === true) continue
    const entries = [spec.command, ...spec.args.filter((arg, i) => !arg.startsWith('-') && !['-e', '--eval', '-p', '--print'].includes(spec.args[i - 1] ?? ''))]
      .map(path => resolve(cwd, path))
    const packageRunner = /(?:^|[/\\])(npm|pnpm|yarn|bun)(?:\.cmd)?$/.test(spec.command)
    const changed = artifact.files.find(file =>
      entries.includes(resolve(cwd, file.path))
      || (packageRunner && /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|(?:scripts|tests)\/)/.test(file.path))
      || (spec.args.includes('--test') && /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]s$/.test(file.path)))
    if (changed) throw new Error(`验证载体已被施工改写：${changed.path}；需宿主为此命令明确配置 allowModifiedInputs，或使用工作区外可信验证器`)
  }
}
export async function capture(cwd: string, scope: string[] | undefined, attemptId: string): Promise<Artifact> {
  if (await workspaceMode(cwd) === 'files') return captureFiles(cwd, scope, attemptId)
  const base = await gitArtifactBase(cwd)
  const changed = (await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', ...(base ? [base] : [])])).stdout
  const untracked = (await git(cwd, ['ls-files', '--others', '-z'])).stdout
  const paths = [...new Set((changed + untracked).split('\0').filter(Boolean))].sort()
  const files: Artifact['files'] = []
  let size = 0
  for (const path of paths) {
    if (scope && !scope.some(s => path === s || (s.endsWith('/') && path.startsWith(s)))) throw new Error(`发现范围外改动：${path}`)
    const full = resolve(cwd, path)
    if (!contains(cwd, full)) throw new Error('成果路径越界')
    const stat = await lstat(full).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return undefined; throw e })
    if (!stat) { files.push({ path, content: null }); continue }
    if (!stat.isFile() || stat.nlink !== 1 || !contains(cwd, await realpath(full))) throw new Error('首版不接收符号链接、硬链接或目录成果')
    size += stat.size
    if (size > 2_000_000) throw new Error('成果超过首版正文证据容量，已停办')
    const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino
        || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs || opened.ctimeMs !== stat.ctimeMs) throw new Error('成果读取身份或版本变化')
      const bytes = Buffer.alloc(opened.size)
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error('成果读取期间正文变化')
        offset += bytesRead
      }
      const extra = await file.read(Buffer.alloc(1), 0, 1, bytes.length)
      const settled = await file.stat(), latest = await lstat(full)
      if (extra.bytesRead || latest.dev !== opened.dev || latest.ino !== opened.ino || settled.nlink !== 1
        || settled.size !== opened.size || settled.mtimeMs !== opened.mtimeMs || settled.ctimeMs !== opened.ctimeMs
        || latest.mtimeMs !== opened.mtimeMs || latest.ctimeMs !== opened.ctimeMs
        || !contains(cwd, await realpath(full))) throw new Error('成果读取期间路径或正文变化')
      if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error('首版不接收二进制或不可无损读取的 UTF-8 成果')
      files.push({ path, content: bytes.toString('utf8') })
    } finally { await file.close() }
  }
  const diff = (await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', ...(base ? [base] : [])])).stdout
  const hash = createHash('sha256').update(JSON.stringify({ files, diff })).digest('hex')
  return { id: randomUUID(), hash, attemptId, files, diff }
}
/** 两次快照之间的净变化；累计成果用于交付，本轮净变化用于编辑预算。 */
export function editedFiles(before: Artifact, after: Artifact): string[] {
  const previous = new Map(before.files.map(f => [f.path, JSON.stringify([f.content, f.mode])]))
  const current = new Map(after.files.map(f => [f.path, JSON.stringify([f.content, f.mode])]))
  return [...new Set([...previous.keys(), ...current.keys()])]
    .filter(path => previous.get(path) !== current.get(path))
}
/** 快照只证明现场，逐路径写入哈希链才能证明归因。 */
export async function assertWriteAttribution(cwd: string, before: Artifact, after: Artifact, task: Task) {
  const filesMode = await workspaceMode(cwd) === 'files'
  if (filesMode) {
    const workspace = fileWorkspaceAt(cwd)
    if (!task.workspace || JSON.stringify(task.workspace) !== JSON.stringify(workspace)) throw new Error('文件归因工作区身份不匹配')
    const writes = (task.writes ?? []).filter(w => w.attemptId === after.attemptId)
    if (new Set(writes.map(w => w.id)).size !== writes.length) throw new Error('文件写入归因记录身份重复')
    if (before.diff !== after.diff) {
      const previous = JSON.parse(before.diff) as { baseline: string; directories: string[] }
      const current = JSON.parse(after.diff) as { baseline: string; directories: string[] }
      const removed = previous.directories.some(d => !current.directories.includes(d))
      const unexplained = current.directories.filter(d => !previous.directories.includes(d)).some(d =>
        !after.files.some(f => f.content !== null && f.path.startsWith(`${d}/`)
          && writes.some(w => w.path === f.path && w.state === 'written' && w.beforeHash === null)))
      if (previous.baseline !== current.baseline || removed || unexplained) {
        throw new Error('文件目录变化缺少归因合同')
      }
    }
  }
  const hash = (content: string | null) => content === null ? null : createHash('sha256').update(content).digest('hex')
  const originals = filesMode ? fileOriginals(cwd) : undefined
  const paths = new Set([...editedFiles(before, after), ...(task.writes ?? []).filter(w => w.attemptId === after.attemptId).map(w => relative(cwd, resolve(cwd, w.path)))])
  for (const path of paths) {
    const records = (task.writes ?? []).filter(w => w.attemptId === after.attemptId && resolve(cwd, w.path) === resolve(cwd, path))
    const previous = before.files.find(f => f.path === path)
    const baseline = originals?.get(path)
    const original = previous ? previous.content : filesMode ? baseline?.content ?? null
      : (await gitArtifactBase(cwd).then(base => base ? git(cwd, ['show', `${base}:${path}`]).catch(() => undefined) : undefined))?.stdout ?? null
    let expected = hash(original)
    let expectedMode = previous ? previous.mode ?? undefined : baseline?.mode
    for (const record of records) {
      if (record.beforeHash !== expected || record.state !== 'written') throw new Error(`写入归因链不完整：${path}`)
      if (filesMode && (record.beforeMode !== expectedMode || record.beforeContent !== original && records[0] === record
        || record.beforeContent === undefined || hash(record.beforeContent) !== record.beforeHash
        || (record.afterHash === deletedFileHash ? record.afterMode !== null : !Number.isInteger(record.afterMode)
          || record.afterMode! < 0 || record.afterMode! > 0o777))) throw new Error(`文件正文或模式归因链不完整：${path}`)
      if (record.afterHash !== deletedFileHash && !/^[a-f0-9]{64}$/.test(record.afterHash)) throw new Error(`写入结果哈希无效：${path}`)
      expected = record.afterHash === deletedFileHash ? null : record.afterHash
      expectedMode = record.afterMode === null ? undefined : record.afterMode
    }
    const final = after.files.find(f => f.path === path)
    const finalHash = hash(final ? final.content : await readFile(resolve(cwd, path), 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null
      throw e
    }))
    if (!records.length || finalHash !== expected) throw new Error(`现场存在未登记或无法归因的改动：${path}`)
    if (filesMode) {
      const mode = final ? final.mode ?? undefined : (await lstat(resolve(cwd, path)).catch(() => undefined))?.mode
      if ((mode === undefined ? undefined : mode & 0o777) !== expectedMode) throw new Error(`现场模式无法归因：${path}`)
    }
  }
}
export interface VerificationInput {
  cwd: string; spec: CheckSpec; version: string; artifact: Artifact; inputHash: string; treeHash: string
}
export interface VerificationOptions {
  root?: string; allowed?: AllowedCheck[]; forbiddenReadPaths?: string[]; timeoutMs?: number
  onStart?: (cwd: string) => void; onPid?: (pid: number) => void; onFinish?: () => void
  onCheck?: (check: Check) => void
  verifyInputs?: (input: VerificationInput) => void | Promise<void>
  taskId?: string
  onContainer?: (runtime: ContainerRuntime, reference: ContainerReference) => void
  containerExec?: ContainerExec
  terminationJournal?: import('./container.ts').ContainerTerminationJournal
  singleProcessJournal?: import('./isolation.ts').SingleProcessTerminationJournal
  onSingleProcess?: (identity: import('./isolation.ts').SingleProcessIdentity) => void
}
async function verificationBase(cwd: string) {
  if (await workspaceMode(cwd) === 'files') { fileWorkspaceAt(cwd); return null }
  return gitBase(cwd)
}
async function verificationMetadata(cwd: string) {
  if (await workspaceMode(cwd) === 'files') {
    return createHash('sha256').update(JSON.stringify(fileWorkspaceAt(cwd))).digest('hex')
  }
  return verificationTreeHash(resolve(cwd, '.git'))
}
/** No process is started here. Persist returned records by append, retaining the original execution logs. */
export async function reuseValidationChecks(cwd: string, specs: CheckSpec[], artifact: Artifact, checks: readonly Check[],
  allowed: readonly AllowedCheck[]): Promise<ReusableCheck[]> {
  const fixed = structuredClone(allowed), requests = specs.map(s => ({ id: s.id, command: s.command, args: [...s.args] }))
  const target = structuredClone(artifact), history = structuredClone(checks)
  const treeHash = await verificationTreeHash(cwd)
  if ((await capture(cwd, undefined, '')).hash !== target.hash) throw new Error('复用检查的成果版本与当前输入不一致')
  const receipts = []
  for (const spec of requests) {
    const receipt = await checkDependencyReceipt(cwd, spec, fixed, target.hash)
    if (receipt) assertVerificationInputs(cwd, [spec], target, fixed)
    receipts.push(receipt)
  }
  if (treeHash !== await verificationTreeHash(cwd) || (await capture(cwd, undefined, '')).hash !== target.hash) {
    throw new Error('复用检查的输入或成果版本在核验期间变化')
  }
  return reusableValidationRecords(requests, target, history, fixed, receipts)
}
export async function verify(cwd: string, specs: CheckSpec[], version: string, signal: AbortSignal, options: VerificationOptions = {}): Promise<Check[]> {
  options = { ...options, allowed: options.allowed ? structuredClone(options.allowed) : undefined }
  const requests = specs.map(spec => ({ id: spec.id, command: spec.command, args: [...spec.args] }))
  if (requests.some(spec => !options.allowed?.find(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args))?.container)) await assertIsolationAvailable()
  const checks: Check[] = []
  for (const spec of requests) {
    signal.throwIfAborted()
    if (options.allowed) assertChecks([spec], options.allowed)
    else if (needsProcessSupervisor(spec.command, spec.args)) assertProcessIsolation({ processes: 'multiple' })
    const sourceArtifact = await capture(cwd, undefined, '')
    const snapshot = await verificationWorkspace(cwd, options.root ?? resolve(tmpdir(), 'onenpc-verification'))
    const artifact = await capture(snapshot.cwd, undefined, '')
    const inputHash = artifact.hash
    if (inputHash !== sourceArtifact.hash || inputHash !== (await capture(cwd, undefined, '')).hash) throw new Error('验证副本与实际成果版本不一致')
    const gitHash = await verificationMetadata(snapshot.cwd)
    const allowed = options.allowed?.find(a => a.command === spec.command && JSON.stringify(a.args) === JSON.stringify(spec.args))
    const dependencyReceipt = await checkDependencyReceipt(snapshot.cwd, spec, options.allowed ?? [], inputHash)
    options.onStart?.(snapshot.cwd)
    const beforeSpawn = async () => {
        if (gitHash !== await verificationMetadata(snapshot.cwd)) throw new Error('验证副本元数据在启动前变化')
        assertVerificationInputs(snapshot.cwd, [spec], artifact, options.allowed ?? [])
        await options.verifyInputs?.({ cwd: snapshot.cwd, spec: { ...spec, args: [...spec.args] }, version, artifact, inputHash, treeHash: snapshot.treeHash })
        signal.throwIfAborted()
        if (gitHash !== await verificationMetadata(snapshot.cwd)
          || snapshot.treeHash !== await verificationTreeHash(cwd) || snapshot.treeHash !== await verificationTreeHash(snapshot.cwd)
          || snapshot.base !== await verificationBase(cwd) || snapshot.base !== await verificationBase(snapshot.cwd)
          || inputHash !== (await capture(cwd, undefined, '')).hash || inputHash !== (await capture(snapshot.cwd, undefined, '')).hash) {
          throw new Error('验证输入或副本版本在启动前变化，禁止运行')
        }
      }
    const result = await (allowed?.container
      ? runContainer({ runtime: allowed.container.runtime, cwd: snapshot.cwd, scratch: snapshot.scratch,
        command: [allowed.container.executable, ...spec.args], taskId: options.taskId ?? version, executionId: randomUUID(),
        signal, timeoutMs: options.timeoutMs, forbiddenPaths: [cwd, ...(options.forbiddenReadPaths ?? [])],
        beforeSpawn, exec: options.containerExec, terminationJournal: options.terminationJournal,
        onReserve: reference => options.onContainer?.(allowed.container!.runtime, reference),
        onCreated: reference => options.onContainer?.(allowed.container!.runtime, reference),
      }).then(result => {
        if (result.termination !== 'confirmed') throw Object.assign(new Error(`容器终止待核：${result.detail ?? ''}`), { unsettled: true })
        return { exitCode: result.exitCode, output: result.output, interrupted: result.interrupted }
      })
      : runIsolated({ ...snapshot, command: spec.command, args: spec.args, signal,
        readPaths: allowed?.readPaths, forbiddenReadPaths: [cwd, ...(options.forbiddenReadPaths ?? [])],
        timeoutMs: options.timeoutMs, onPid: options.onPid, beforeSpawn,
        ...(options.singleProcessJournal && options.taskId ? {
          execution: { taskId: options.taskId, executionId: randomUUID() },
          terminationJournal: {
            reserve: async identity => {
              await options.singleProcessJournal!.reserve(identity)
              options.onSingleProcess?.(identity)
            },
            started: (identity, pid) => options.singleProcessJournal!.started(identity, pid),
            closed: receipt => options.singleProcessJournal!.closed(receipt),
            read: identity => options.singleProcessJournal!.read(identity),
          },
        } : {}),
      })).catch(error => {
        // OCI reservation is authoritative until exact cleanup is confirmed, including thrown transport errors.
        if (!allowed?.container && !(error as { unsettled?: boolean }).unsettled) options.onFinish?.()
        if (!allowed?.container && error instanceof Error && error.message.startsWith('验证程序不可用：')) {
          return { exitCode: -1, output: error.message, interrupted: 'start-failed' as const }
        }
        throw error
      })
    try {
      if (dependencyReceipt && (snapshot.treeHash !== await verificationTreeHash(snapshot.cwd)
        || snapshot.treeHash !== await verificationTreeHash(cwd)
        || gitHash !== await verificationMetadata(snapshot.cwd)
        || snapshot.base !== await verificationBase(cwd) || snapshot.base !== await verificationBase(snapshot.cwd)
        || inputHash !== (await capture(cwd, undefined, '')).hash)) {
        throw new Error('依赖检查执行期间输入变化，禁止保存可复用结果')
      }
    } catch (error) {
      options.onFinish?.()
      throw error
    }
    const check: ReusableCheck = { ...spec, version, ...result, at: new Date().toISOString(),
      isolation: { backend: allowed?.container ? 'oci' : 'macos-seatbelt', cwd: snapshot.cwd, inputHash },
      ...dependencyReceipt }
    options.onCheck?.(check)
    options.onFinish?.()
    checks.push(check)
    if (signal.aborted || check.interrupted) break
  }
  return checks
}
