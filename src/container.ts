import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import type { Check } from './domain.ts'

/** Only administrator configuration, never model-provided runtime flags or environment. */
export interface ContainerRuntime {
  kind: 'docker' | 'podman'
  executable: string
  image: string
  endpoint?: string
  pidsLimit?: number
  memoryMb?: number
}
/** Persist the reservation before create; preserve it whenever termination is unknown. */
export interface ContainerReference {
  name: string
  taskId: string
  executionId: string
  token: string
  id?: string
}
/** Termination evidence only, never a successful verification result. */
export interface ContainerStopReceipt {
  version: 1
  runtime: ContainerRuntime
  reference: ContainerReference & { id: string }
  state: { status: 'created' | 'configured' | 'exited'; running: false; exitCode: number; startedAt: string; finishedAt: string }
  stoppedAt: string
}
/** Callbacks must commit durably before resolving. The pipeline owns the protected directory. */
export interface ContainerTerminationJournal {
  stopping(runtime: ContainerRuntime, reference: ContainerReference & { id: string }): void | Promise<void>
  stopped(receipt: ContainerStopReceipt): void | Promise<void>
  read(runtime: ContainerRuntime, reference: ContainerReference): ContainerStopReceipt | undefined | Promise<ContainerStopReceipt | undefined>
}
export interface ContainerResult {
  exitCode: number
  output: string
  interrupted?: Check['interrupted']
  termination: 'confirmed' | 'unknown'
  reference: ContainerReference
  detail?: string
}
export interface ContainerExecResult {
  exitCode: number
  stdout: string
  stderr: string
  interrupted?: Check['interrupted']
}
export interface ContainerExecOptions {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  outputLimit: number
  signal?: AbortSignal
}
/** An injected executor must bound output and settle on timeout/abort, just like the default. */
export type ContainerExec = (executable: string, args: readonly string[], options: ContainerExecOptions) => Promise<ContainerExecResult>
export interface ContainerCommand {
  runtime: ContainerRuntime
  cwd: string
  scratch: string
  /** A single trusted argv, with an absolute in-image executable. No shell expansion. */
  command: readonly string[]
  taskId: string
  executionId: string
  signal: AbortSignal
  timeoutMs?: number
  outputLimit?: number
  /** Optional deny-only guard: never mounted or passed to the container. */
  forbiddenPaths?: readonly string[]
  onReserve: (reference: ContainerReference) => void | Promise<void>
  onCreated?: (reference: ContainerReference) => void | Promise<void>
  onFinish?: () => void | Promise<void>
  beforeSpawn?: () => void | Promise<void>
  exec?: ContainerExec
  terminationJournal?: ContainerTerminationJournal
}
export interface ContainerRecovery {
  runtime: ContainerRuntime
  reference: ContainerReference
  exec?: ContainerExec
  onFinish?: () => void | Promise<void>
  terminationJournal?: ContainerTerminationJournal
}

const labelKeys = { taskId: 'dsh.onenpc.task', executionId: 'dsh.onenpc.execution', token: 'dsh.onenpc.token' } as const
const containerEnv = {
  HOME: '/scratch', TMPDIR: '/scratch', TMP: '/scratch', TEMP: '/scratch',
  XDG_CACHE_HOME: '/scratch', npm_config_offline: 'true', npm_config_audit: 'false',
} as const
const within = (parent: string, path: string) => {
  const part = relative(parent, path)
  return part === '' || (part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}
const overlaps = (a: string, b: string) => within(a, b) || within(b, a)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value)
const hexId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
function positive(value: number, max: number, field: string) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`OCI ${field} 必须为 1～${max} 的整数`)
  return value
}
function assertReference(ref: ContainerReference) {
  if (!/^onenpc-[a-f0-9]{32}$/.test(ref.name) || !hexId(ref.token) ||
    !text(ref.taskId) || !text(ref.executionId) || ref.taskId.length > 256 || ref.executionId.length > 256 ||
    (ref.id !== undefined && !hexId(ref.id))) throw new Error('OCI 容器 journal 身份格式无效')
}
/** Stable identity key also binds the administrator's runtime, not just container labels. */
export function containerStopKey(runtime: ContainerRuntime, ref: ContainerReference): string {
  assertReference(ref)
  if (!['docker', 'podman'].includes(runtime.kind) || !text(runtime.executable) || !isAbsolute(runtime.executable)
    || !text(runtime.image) || !/@sha256:[a-f0-9]{64}$/.test(runtime.image)
    || (runtime.endpoint !== undefined && !/^unix:\/\/\/[^?#%\0\r\n]+$/.test(runtime.endpoint))) throw new Error('OCI 停止回执 runtime 无效')
  return JSON.stringify([runtime.kind, runtime.executable, runtime.image, runtime.endpoint ?? null,
    positive(runtime.pidsLimit ?? 128, 4096, 'pidsLimit'), positive(runtime.memoryMb ?? 512, 65536, 'memoryMb'),
    ref.taskId, ref.executionId, ref.name, ref.token])
}
export function assertContainerStopReceipt(receipt: ContainerStopReceipt, runtime: ContainerRuntime, ref: ContainerReference): void {
  if (!record(receipt) || Object.keys(receipt).some(key => !['version', 'runtime', 'reference', 'state', 'stoppedAt'].includes(key))
    || receipt.version !== 1 || !record(receipt.runtime) || !record(receipt.reference) || !record(receipt.state)
    || containerStopKey(receipt.runtime, receipt.reference) !== containerStopKey(runtime, ref)
    || !hexId(receipt.reference.id) || (ref.id !== undefined && ref.id !== receipt.reference.id)
    || Object.keys(receipt.reference).some(key => !['id', 'name', 'taskId', 'executionId', 'token'].includes(key))
    || Object.keys(receipt.runtime).some(key => !['kind', 'executable', 'image', 'endpoint', 'pidsLimit', 'memoryMb'].includes(key))
    || Object.keys(receipt.state).length !== 5 || receipt.state.running !== false
    || !['created', 'exited', ...(runtime.kind === 'podman' ? ['configured'] : [])].includes(receipt.state.status)
    || !Number.isInteger(receipt.state.exitCode) || receipt.state.exitCode < 0 || receipt.state.exitCode > 255
    || typeof receipt.stoppedAt !== 'string' || !Number.isFinite(Date.parse(receipt.stoppedAt))
    || new Date(receipt.stoppedAt).toISOString() !== receipt.stoppedAt) throw new Error('OCI 精确停止回执损坏或身份不符')
  if (receipt.state.status === 'exited') {
    if (executionTime(receipt.state.finishedAt) < executionTime(receipt.state.startedAt)) throw new Error('OCI 停止回执执行时间矛盾')
  } else if (receipt.state.exitCode !== 0 || [receipt.state.startedAt, receipt.state.finishedAt].some(value =>
    typeof value !== 'string' || !/^0001-01-01T00:00:00(?:\.0{1,9})?(?:Z|\+00:00)$/.test(value))) throw new Error('OCI 未启动停止回执时间矛盾')
}
async function canonicalDirectory(path: string) {
  if (!text(path) || !isAbsolute(path)) throw new Error('OCI 挂载目录必须为绝对路径')
  const canonical = await realpath(path)
  if (canonical === sep || /[,\0\r\n]/.test(canonical) || !(await lstat(canonical)).isDirectory()) throw new Error('OCI 挂载目录无效')
  return canonical
}
async function runtimeConfig(input: ContainerRuntime, mounts: readonly string[] = []) {
  const runtime = { ...input }
  const allowed = ['kind', 'executable', 'image', 'endpoint', 'pidsLimit', 'memoryMb']
  if (Object.keys(runtime).some(key => !allowed.includes(key))) throw new Error('OCI 不接受额外 runtime 参数')
  if (!['docker', 'podman'].includes(runtime.kind) || !text(runtime.executable) || !isAbsolute(runtime.executable)) throw new Error('OCI 必须显式配置可信 Docker/Podman CLI 绝对路径')
  if (!text(runtime.image) || !/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(runtime.image)) throw new Error('OCI 镜像必须固定 repository@sha256 digest')
  let socket: string | undefined
  if (runtime.endpoint !== undefined) {
    if (!text(runtime.endpoint) || !/^unix:\/\/\/[^?#%\0\r\n]+$/.test(runtime.endpoint)) throw new Error('OCI endpoint 仅允许管理员配置本地 unix socket，禁止 TCP')
    socket = resolve(runtime.endpoint.slice('unix://'.length))
    if (socket === sep) throw new Error('OCI endpoint 不是 unix socket 路径')
    try {
      socket = await realpath(socket)
      if (!(await lstat(socket)).isSocket()) throw new Error('OCI endpoint 不是 unix socket')
    } catch (error) {
      // A missing configured socket is handled as a daemon failure, not a fallback.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    runtime.endpoint = `unix://${socket}`
  }
  const executable = await realpath(runtime.executable)
  await access(executable, constants.X_OK)
  if (!(await lstat(executable)).isFile() ||
    mounts.some(path => within(path, runtime.executable) || within(path, executable) || (socket && within(path, socket)))) {
    throw new Error('OCI 可信 CLI 或 daemon socket 不得位于验证工作目录内')
  }
  return {
    ...runtime, executable,
    pidsLimit: positive(runtime.pidsLimit ?? 128, 4096, 'pidsLimit'),
    memoryMb: positive(runtime.memoryMb ?? 512, 65536, 'memoryMb'),
  }
}

/** Killing this client is not container termination evidence. */
export const executeContainerCli: ContainerExec = (executable, args, options) => new Promise(done => {
  if (options.signal?.aborted) { done({ exitCode: -1, stdout: '', stderr: '', interrupted: 'cancelled' }); return }
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  let bytes = 0, finished = false, interrupted: Check['interrupted']
  let fallback: NodeJS.Timeout | undefined
  const child = spawn(executable, [...args], { cwd: options.cwd, env: { ...options.env }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
  const finish = (code: number | null) => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    clearTimeout(fallback)
    options.signal?.removeEventListener('abort', cancel)
    child.stdout.destroy()
    child.stderr.destroy()
    done({ exitCode: interrupted ? -1 : code ?? -1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), ...(interrupted ? { interrupted } : {}) })
  }
  const stop = (reason: Check['interrupted']) => {
    if (finished || interrupted) return
    interrupted = reason
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    // Bound a trusted CLI that leaves inherited pipes open. This says nothing about the container.
    fallback = setTimeout(() => finish(-1), 250)
  }
  const cancel = () => stop('cancelled')
  const timer = setTimeout(() => stop('timeout'), options.timeoutMs)
  options.signal?.addEventListener('abort', cancel, { once: true })
  const collect = (target: Buffer[], chunk: Buffer) => {
    const remaining = Math.max(0, options.outputLimit - bytes)
    if (remaining) target.push(chunk.subarray(0, remaining))
    bytes += chunk.length
    if (bytes > options.outputLimit) stop('output-limit')
  }
  child.stdout.on('data', chunk => collect(stdout, chunk))
  child.stderr.on('data', chunk => collect(stderr, chunk))
  child.on('error', error => {
    collect(stderr, Buffer.from(String(error)))
    interrupted ??= 'start-failed'
    finish(-1)
  })
  child.on('close', finish)
  if (options.signal?.aborted) cancel()
})

async function context(runtime: Awaited<ReturnType<typeof runtimeConfig>>, exec: ContainerExec) {
  const home = await mkdtemp(join(tmpdir(), 'onenpc-oci-cli-'))
  const env: NodeJS.ProcessEnv = {
    HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    DOCKER_CONFIG: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    PATH: [dirname(runtime.executable), '/usr/bin', '/bin'].join(':'),
    LANG: 'C', LC_ALL: 'C',
  }
  const prefix = runtime.endpoint
    ? runtime.kind === 'docker' ? ['--host', runtime.endpoint] : ['--remote', '--url', runtime.endpoint]
    : []
  return {
    call: async (args: readonly string[], options: Partial<ContainerExecOptions> = {}) => {
      try {
        return await exec(runtime.executable, [...prefix, ...args], {
          cwd: home, env: { ...env }, timeoutMs: 10_000, outputLimit: 512_000, ...options,
        })
      } catch (error) {
        return { exitCode: -1, stdout: '', stderr: String(error), interrupted: 'start-failed' as const }
      }
    },
    close: () => rm(home, { recursive: true, force: true }),
  }
}
type Context = Awaited<ReturnType<typeof context>>
type Inspection = { kind: 'found'; reference: ContainerReference; running: boolean; exitCode: number; item: Record<string, unknown> } |
  { kind: 'absent' | 'unknown'; detail: string }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function writableContainerPath(path: string) {
  const normalized = posix.normalize(path).replace(/^\/+/, '/')
  return ['/verification', '/scratch'].some(root => normalized === root || normalized.startsWith(`${root}/`))
}
function environment(value: unknown) {
  if (!Array.isArray(value)) throw new Error('OCI Env 必须为完整数组')
  const result = new Map<string, string>()
  for (const entry of value) {
    if (!text(entry)) throw new Error('OCI Env 格式无效')
    const split = entry.indexOf('='), key = entry.slice(0, split), content = entry.slice(split + 1)
    if (split < 1 || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) || result.has(key)) throw new Error('OCI Env 名称无效或重复')
    // --env overrides individual keys; it does not erase image-provided loader/startup hooks.
    if (/^(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|IFS|LD_.*|DYLD_.*|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONINSPECT|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|PERLLIB|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|GCONV_PATH|LOCPATH|BASH_FUNC_.*)$/i.test(key) ||
      (/^(?:npm_config_|NPM_CONFIG_)/i.test(key) && !Object.hasOwn(containerEnv, key))) {
      throw new Error(`OCI 拒绝危险继承环境：${key}`)
    }
    if (key.toUpperCase() === 'PATH' && content.split(':').some(path => !posix.isAbsolute(path) || writableContainerPath(path))) {
      throw new Error('OCI PATH 不得包含相对路径或可写挂载')
    }
    result.set(key, content)
  }
  return result
}
function imageIdentity(value: unknown, kind: ContainerRuntime['kind']): string {
  if (typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)) return value
  // Podman inspect serializes image IDs without Docker's algorithm prefix.
  if (kind === 'podman' && hexId(value)) return `sha256:${value}`
  throw new Error('OCI 镜像缺少完整 sha256 Image ID')
}
async function inspectImage(ctx: Context, runtime: ContainerRuntime) {
  const image = runtime.image
  const response = await ctx.call(['image', 'inspect', image])
  if (response.exitCode !== 0 || response.interrupted) throw new Error(`OCI 镜像 inspect 失败：${response.stderr}`)
  const data: unknown = JSON.parse(response.stdout)
  if (!Array.isArray(data) || data.length !== 1 || !record(data[0]) || !record(data[0].Config)) {
    throw new Error('OCI 镜像 inspect 缺少唯一 Config')
  }
  const id = imageIdentity(data[0].Id, runtime.kind)
  if (!Array.isArray(data[0].RepoDigests) || !data[0].RepoDigests.includes(image)) {
    throw new Error('OCI 镜像 RepoDigests 与固定 repository@digest 不匹配')
  }
  const env = environment(data[0].Config.Env === null ? [] : data[0].Config.Env)
  for (const [key, value] of Object.entries(containerEnv)) env.set(key, value)
  return { id, env }
}
const sameArgv = (actual: unknown, expected: readonly string[]) =>
  Array.isArray(actual) && actual.length === expected.length && actual.every((arg, index) => arg === expected[index])
function assertExecutionContract(item: Record<string, unknown>, command: readonly string[], expected: Awaited<ReturnType<typeof inspectImage>>, kind: ContainerRuntime['kind']) {
  const config = item.Config
  if (imageIdentity(item.Image, kind) !== expected.id || !record(config) || config.WorkingDir !== '/verification' ||
    !sameArgv(config.Entrypoint, [command[0]!]) ||
    // Engines may serialize an empty Cmd as null; nonempty argv must match exactly.
    !sameArgv(config.Cmd === null ? [] : config.Cmd, command.slice(1)) || item.Path !== command[0] || !sameArgv(item.Args, command.slice(1))) {
    throw new Error('OCI 实际 Image/WorkingDir/Entrypoint/Cmd 与 Path/Args 不符合精确请求合同')
  }
  const env = environment(config.Env)
  if (env.size !== expected.env.size || [...expected.env].some(([key, value]) => env.get(key) !== value)) {
    throw new Error('OCI 实际 Config.Env 不符合镜像基线与显式环境合同')
  }
}
/** RFC3339Nano comparison retains sub-millisecond ordering; Go zero times are not executions. */
function executionTime(value: unknown): bigint {
  if (typeof value !== 'string') throw new Error('OCI 缺少执行时间')
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match) throw new Error('OCI 执行时间格式无效')
  const base = Date.parse(`${match[1]}Z`)
  if (!Number.isFinite(base) || new Date(base).toISOString().slice(0, 19) !== match[1]) throw new Error('OCI 执行时间无效')
  const zone = match[3]!
  const hours = zone === 'Z' ? 0 : Number(zone.slice(1, 3)), minutes = zone === 'Z' ? 0 : Number(zone.slice(4))
  if (hours > 23 || minutes > 59) throw new Error('OCI 执行时间时区无效')
  const offset = (hours * 60 + minutes) * 60_000 * (zone.startsWith('-') ? -1 : 1)
  const timestamp = BigInt(base - offset) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'))
  if (timestamp <= 0n) throw new Error('OCI 执行时间为零或未启动')
  return timestamp
}
function assertState(item: Record<string, unknown>, phase: 'created' | 'exited', kind: ContainerRuntime['kind']) {
  const state = item.State
  const statuses = phase === 'created' && kind === 'podman' ? ['created', 'configured'] : [phase]
  if (!record(state) || !statuses.includes(String(state.Status)) || state.Running !== false || state.Error !== '' ||
    ['Paused', 'Restarting', 'Dead', 'OOMKilled'].some(key => state[key] !== undefined && state[key] !== false)) {
    throw new Error(`OCI 状态不是一致的 ${phase} 或含运行错误`)
  }
  if (phase === 'created') {
    if (state.ExitCode !== 0 || ['StartedAt', 'FinishedAt'].some(key =>
      typeof state[key] !== 'string' || !/^0001-01-01T00:00:00(?:\.0{1,9})?(?:Z|\+00:00)$/.test(state[key]))) {
      throw new Error('OCI created 退出码或未启动时间不一致')
    }
  } else if (executionTime(state.FinishedAt) < executionTime(state.StartedAt)) {
    throw new Error('OCI 完成时间早于启动时间')
  }
}
async function inspect(ctx: Context, ref: ContainerReference): Promise<Inspection> {
  const target = ref.id ?? ref.name
  const response = await ctx.call(['container', 'inspect', target])
  if (response.interrupted) return { kind: 'unknown', detail: 'OCI inspect 中断，终止未确认' }
  if (response.exitCode !== 0) {
    // Recognize only the CLI's precise missing-object diagnostics, never connection/auth failures.
    const missing = [
      `Error: No such container: ${target}`, `Error response from daemon: No such container: ${target}`,
      `Error: no such container ${target}`, `Error: no such object: ${target}`,
      `Error: inspecting object: no such container ${target}`,
      `Error: no container with name or ID "${target}" found: no such container`,
    ]
    return { kind: response.stdout.trim() === '' || response.stdout.trim() === '[]'
      ? missing.includes(response.stderr.trim()) ? 'absent' : 'unknown' : 'unknown',
    detail: response.stderr || 'OCI inspect 失败' }
  }
  try {
    const data: unknown = JSON.parse(response.stdout)
    if (!Array.isArray(data) || data.length !== 1 || !record(data[0])) throw new Error('inspect 对象数量不符')
    const item = data[0]
    if (!record(item.Config) || !record(item.Config.Labels) || !record(item.State)) throw new Error('inspect 缺少 Config/Labels/State')
    const labels = item.Config.Labels
    if (!hexId(item.Id) || (ref.id && ref.id !== item.Id) || (item.Name !== ref.name && item.Name !== `/${ref.name}`) ||
      typeof item.State.Running !== 'boolean' || !Number.isInteger(item.State.ExitCode) ||
      Number(item.State.ExitCode) < 0 || Number(item.State.ExitCode) > 255 ||
      Object.entries(labelKeys).some(([field, label]) => labels[label] !== ref[field as keyof typeof labelKeys])) {
      throw new Error('inspect 容器 ID/name/labels 或状态不符')
    }
    return { kind: 'found', reference: { ...ref, id: item.Id }, running: item.State.Running, exitCode: Number(item.State.ExitCode), item }
  } catch (error) { return { kind: 'unknown', detail: `OCI 身份核对失败：${String(error)}` } }
}

function assertConfiguration(found: Extract<Inspection, { kind: 'found' }>, runtime: Awaited<ReturnType<typeof runtimeConfig>>, cwd: string, scratch: string) {
  const host = found.item.HostConfig, mounts = found.item.Mounts
  const memory = runtime.memoryMb * 1024 * 1024
  // Podman may report an expanded CapDrop list rather than the original "ALL".
  const noPodmanCaps = runtime.kind === 'podman' &&
    Array.isArray(found.item.EffectiveCaps) && found.item.EffectiveCaps.length === 0 &&
    Array.isArray(found.item.BoundingCaps) && found.item.BoundingCaps.length === 0
  if (found.running || !record(host) || host.ReadonlyRootfs !== true || host.Privileged !== false ||
    host.NetworkMode !== 'none' || !['', 'private'].includes(String(host.PidMode)) || host.IpcMode !== 'private' ||
    host.PidsLimit !== runtime.pidsLimit || host.Memory !== memory || host.MemorySwap !== memory ||
    !(host.CapAdd === null || (Array.isArray(host.CapAdd) && host.CapAdd.length === 0)) ||
    !record(host.RestartPolicy) || !['no', ...(runtime.kind === 'podman' ? [''] : [])].includes(String(host.RestartPolicy.Name)) ||
    host.RestartPolicy.MaximumRetryCount !== 0 ||
    (runtime.kind === 'podman' && !noPodmanCaps) ||
    (!noPodmanCaps && (!Array.isArray(host.CapDrop) || !host.CapDrop.some(cap => cap === 'ALL' || cap === 'CAP_ALL'))) ||
    !Array.isArray(host.SecurityOpt) || !host.SecurityOpt.some(opt => opt === 'no-new-privileges' || opt === 'no-new-privileges=true')) {
    throw new Error('OCI 实际 namespace/权限/rootfs/cgroup 限额不符合隔离合同')
  }
  // Image VOLUME declarations may add anonymous mounts. Do not start such a container.
  if (!Array.isArray(mounts) || mounts.length !== 2 ||
    [[cwd, '/verification'], [scratch, '/scratch']].some(([source, destination]) =>
      !mounts.some(m => record(m) && m.Type === 'bind' && m.Source === source && m.Destination === destination && m.RW === true))) {
    throw new Error('OCI 实际挂载必须且只能为 verification rw 与 scratch rw')
  }
}

async function cleanup(ctx: Context, ref: ContainerReference, runtime: ContainerRuntime, journal?: ContainerTerminationJournal): Promise<{ termination: ContainerResult['termination']; detail?: string; reference: ContainerReference }> {
  if (journal) {
    let exact = ref
    try {
      const saved = await journal.read(runtime, ref)
      if (saved) assertContainerStopReceipt(saved, runtime, ref)
      const found = await inspect(ctx, ref)
      if (found.kind === 'absent' && saved) return { termination: 'confirmed', reference: { ...saved.reference } }
      if (found.kind !== 'found') return { termination: 'unknown', reference: ref, detail: found.detail }
      exact = found.reference
      if (saved && (found.running || exact.id !== saved.reference.id || !record(found.item.State)
        || found.item.State.StartedAt !== saved.state.startedAt || found.item.State.FinishedAt !== saved.state.finishedAt
        || found.item.State.Status !== saved.state.status || found.exitCode !== saved.state.exitCode)) {
        return { termination: 'unknown', reference: exact, detail: 'OCI 持久停止后执行身份或生命周期变化，旧回执不能授权新运行' }
      }
      const identity = { ...exact, id: exact.id! }
      await journal.stopping({ ...runtime }, identity)
      let stopped = found
      if (found.running) {
        const stop = await ctx.call(['stop', '--time', '0', identity.id])
        if (stop.exitCode !== 0 || stop.interrupted) return { termination: 'unknown', reference: exact, detail: 'OCI stop 未成功确认' }
        const inspected = await inspect(ctx, identity)
        if (inspected.kind !== 'found') return { termination: 'unknown', reference: exact, detail: inspected.detail }
        stopped = inspected
      }
      const state = stopped.item.State
      if (stopped.running || !record(state) || ['Paused', 'Restarting'].some(key => state[key] !== undefined && state[key] !== false) ||
        !['created', 'exited', ...(runtime.kind === 'podman' ? ['configured'] : [])].includes(String(state.Status))) {
        return { termination: 'unknown', reference: exact, detail: 'OCI 未取得一致的精确非 running 状态' }
      }
      const receipt: ContainerStopReceipt = { version: 1, runtime: { ...runtime }, reference: identity,
        state: { status: state.Status as ContainerStopReceipt['state']['status'], running: false, exitCode: stopped.exitCode,
          startedAt: state.StartedAt as string, finishedAt: state.FinishedAt as string },
        stoppedAt: new Date().toISOString() }
      assertContainerStopReceipt(receipt, runtime, identity)
      // A crash after this commit and before/after rm can be recovered without guessing from absence.
      if (!saved) await journal.stopped(receipt)
      const removal = await ctx.call(['rm', '--volumes', identity.id])
      if (removal.exitCode !== 0 || removal.interrupted) return { termination: 'unknown', reference: exact, detail: 'OCI rm 未成功确认，停止回执保留' }
      const after = await inspect(ctx, identity)
      return after.kind === 'absent' ? { termination: 'confirmed', reference: exact }
        : { termination: 'unknown', reference: exact, detail: after.kind === 'unknown' ? after.detail : 'OCI rm 后容器仍存在' }
    } catch {
      return { termination: 'unknown', reference: exact, detail: 'OCI 停止 journal 未取得精确持久确认' }
    }
  }
  // Compatibility path: rm + absence proves this call's termination, not restart-safe persistence.
  // Callers must supply terminationJournal to close the cleanup/projection crash window.
  const found = await inspect(ctx, ref)
  // Missing before removal can be a lost create response or missing journal history. It proves nothing.
  if (found.kind !== 'found') return { termination: 'unknown', reference: ref, detail: found.detail }
  const exact = found.reference
  const removal = await ctx.call(['rm', '--force', '--volumes', exact.id!])
  if (removal.exitCode !== 0 || removal.interrupted) return { termination: 'unknown', reference: exact, detail: removal.stderr || 'OCI force rm 未成功确认' }
  const after = await inspect(ctx, exact)
  return after.kind === 'absent'
    ? { termination: 'confirmed', reference: exact }
    : { termination: 'unknown', reference: exact, detail: after.kind === 'unknown' ? after.detail : 'OCI force rm 后容器仍存在' }
}

/** No auto-removal, pull, host namespace, ambient context, host credentials, or extra mounts. */
export async function runContainer(original: ContainerCommand): Promise<ContainerResult> {
  const allowed = ['runtime', 'cwd', 'scratch', 'command', 'taskId', 'executionId', 'signal', 'timeoutMs', 'outputLimit', 'forbiddenPaths', 'onReserve', 'onCreated', 'onFinish', 'beforeSpawn', 'exec', 'terminationJournal']
  if (Object.keys(original).some(key => !allowed.includes(key))) throw new Error('OCI 不接受 source/store/readPaths、环境或额外执行参数')
  const input = { ...original, runtime: { ...original.runtime }, command: [...original.command], forbiddenPaths: [...original.forbiddenPaths ?? []] }
  if (input.command.length === 0 || input.command.some(arg => typeof arg !== 'string' || /[\0\r\n]/.test(arg)) ||
    !text(input.command[0]) || !input.command[0].startsWith('/') ||
    input.command[0].split('/').some(part => part === '..') || input.command.length > 4096) throw new Error('OCI 仅执行可信单个 command 数组，入口须为容器内绝对路径')
  if (writableContainerPath(input.command[0])) throw new Error('OCI 入口不得位于可写 verification/scratch 挂载')
  input.command[0] = posix.normalize(input.command[0]).replace(/^\/+/, '/')
  const timeoutMs = positive(input.timeoutMs ?? 120_000, 86_400_000, 'timeoutMs')
  const outputLimit = positive(input.outputLimit ?? 1_000_000, 64_000_000, 'outputLimit')
  const cwd = await canonicalDirectory(input.cwd), scratch = await canonicalDirectory(input.scratch)
  if (overlaps(cwd, scratch)) throw new Error('OCI verification 与 scratch 必须为互不覆盖的独立目录')
  for (const path of input.forbiddenPaths) {
    if (!text(path) || !isAbsolute(path)) throw new Error('OCI forbiddenPaths 必须为绝对路径')
    const canonical = await realpath(path)
    if (overlaps(canonical, cwd) || overlaps(canonical, scratch)) throw new Error('OCI 挂载不得涵盖 source/store/readPaths')
  }
  const runtime = await runtimeConfig(input.runtime, [cwd, scratch])
  const reference: ContainerReference = { name: `onenpc-${randomBytes(16).toString('hex')}`, token: randomBytes(32).toString('hex'), taskId: input.taskId, executionId: input.executionId }
  assertReference(reference)
  input.signal.throwIfAborted()
  // Await durable persistence before any operation that could create a container.
  await input.onReserve({ ...reference })
  const ctx = await context(runtime, input.exec ?? executeContainerCli)
  let current = reference
  let result: Pick<ContainerResult, 'exitCode' | 'output' | 'interrupted'> = { exitCode: -1, output: '', interrupted: 'start-failed' }
  let detail: string | undefined
  try {
    if (input.signal.aborted) {
      await input.onFinish?.()
      return { exitCode: -1, output: '', interrupted: 'cancelled', termination: 'confirmed', reference }
    }
    let expectedImage: Awaited<ReturnType<typeof inspectImage>>
    try {
      expectedImage = await inspectImage(ctx, runtime)
    } catch (error) {
      // Only image inspect ran: there is affirmative evidence create was never invoked.
      await input.onFinish?.()
      return { exitCode: -1, output: String(error), interrupted: input.signal.aborted ? 'cancelled' : 'start-failed',
        termination: 'confirmed', reference }
    }
    const args = [
      'create', '--pull=never', '--name', reference.name,
      ...Object.entries(labelKeys).flatMap(([field, key]) => ['--label', `${key}=${reference[field as keyof typeof labelKeys]}`]),
      '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      // Docker has a private PID namespace by default; unlike Podman it does not accept "private".
      ...(runtime.kind === 'podman' ? ['--pid=private'] : []),
      '--ipc=private', `--pids-limit=${runtime.pidsLimit}`, `--memory=${runtime.memoryMb}m`, `--memory-swap=${runtime.memoryMb}m`,
      '--workdir=/verification', `--entrypoint=${input.command[0]}`,
      ...Object.entries(containerEnv).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      '--mount', `type=bind,src=${cwd},dst=/verification,rw`,
      '--mount', `type=bind,src=${scratch},dst=/scratch,rw`,
      runtime.image, ...input.command.slice(1),
    ]
    try {
      await input.beforeSpawn?.()
      input.signal.throwIfAborted()
    } catch (error) {
      // create has never been invoked; this is affirmative no-start evidence.
      await input.onFinish?.()
      return { exitCode: -1, output: String(error), interrupted: input.signal.aborted ? 'cancelled' : 'start-failed',
        termination: 'confirmed', reference }
    }
    const created = await ctx.call(args, { signal: input.signal, timeoutMs })
    const createdId = created.stdout.trim()
    if (created.exitCode !== 0 || created.interrupted || !hexId(createdId)) {
      result = { exitCode: -1, output: created.stdout + created.stderr, interrupted: input.signal.aborted ? 'cancelled' : created.interrupted ?? 'start-failed' }
    } else {
      current = { ...reference, id: createdId }
      const found = await inspect(ctx, current)
      if (found.kind !== 'found') detail = found.detail
      else {
        try {
          assertConfiguration(found, runtime, cwd, scratch)
          assertExecutionContract(found.item, input.command, expectedImage, runtime.kind)
          assertState(found.item, 'created', runtime.kind)
          await input.onCreated?.({ ...current })
          if (input.signal.aborted) result.interrupted = 'cancelled'
          else {
            const started = await ctx.call(['start', '--attach', current.id!], { signal: input.signal, timeoutMs, outputLimit })
            result = { exitCode: -1, output: started.stdout + started.stderr, ...(started.interrupted ? { interrupted: started.interrupted } : {}) }
            if (input.signal.aborted) result.interrupted ??= 'cancelled'
            if (started.exitCode !== 0) {
              result.interrupted ??= 'start-failed'
              detail = `OCI start/attach CLI 失败：${started.exitCode}`
            }
            if (!result.interrupted) {
              const exited = await inspect(ctx, current)
              if (exited.kind === 'found') {
                assertConfiguration(exited, runtime, cwd, scratch)
                assertExecutionContract(exited.item, input.command, expectedImage, runtime.kind)
                assertState(exited.item, 'exited', runtime.kind)
                result.exitCode = exited.exitCode
              } else {
                result.interrupted = 'start-failed'
                detail = exited.detail
              }
            }
          }
        } catch (error) {
          result.interrupted = 'start-failed'
          detail = `OCI 执行合同、生命周期或身份持久化失败：${String(error)}`
        }
      }
    }
    const ended = await cleanup(ctx, current, runtime, input.terminationJournal)
    if (ended.termination === 'unknown') return { ...result, exitCode: -1, interrupted: result.interrupted ?? 'start-failed', ...ended, detail: ended.detail ?? detail }
    // The pipeline must never release its journal/lease based on a client process exit.
    await input.onFinish?.()
    return { ...result, ...ended, ...(detail ? { detail } : {}) }
  } finally { await ctx.close() }
}

/** Inspect only the persisted exact identity. Never infer termination from missing state or a PID. */
export async function recoverContainer(input: ContainerRecovery): Promise<ContainerResult> {
  const reference = { ...input.reference }
  assertReference(reference)
  const runtime = await runtimeConfig(input.runtime)
  const ctx = await context(runtime, input.exec ?? executeContainerCli)
  try {
    const ended = await cleanup(ctx, reference, runtime, input.terminationJournal)
    if (ended.termination === 'confirmed') await input.onFinish?.()
    return { exitCode: -1, output: '', interrupted: 'cancelled', ...ended }
  } finally { await ctx.close() }
}
