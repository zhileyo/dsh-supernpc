import { spawn, execFile } from 'node:child_process'
import { access, realpath, lstat, mkdtemp, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { resolve, dirname, join, delimiter, isAbsolute, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { Check } from './domain.ts'

const sandbox = '/usr/bin/sandbox-exec'
const exec = promisify(execFile)
const within = (parent: string, path: string) => {
  const part = relative(parent, path)
  return part === '' || (part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}
const quote = (value: string) => JSON.stringify(value)
export interface IsolationRequirements { processes?: 'single' | 'multiple' }
export interface SingleProcessIdentity { taskId: string; executionId: string; epoch: string }
export interface SingleProcessReceipt {
  version: 1
  backend: 'macos-seatbelt-single'
  identity: SingleProcessIdentity
  kind: 'closed' | 'not-started'
  pid?: number
  exitCode: number | null
  signal: NodeJS.Signals | null
  closedAt: string
}
export interface SingleProcessTerminationJournal {
  reserve(identity: SingleProcessIdentity): void | Promise<void>
  started(identity: SingleProcessIdentity, pid: number): void | Promise<void>
  closed(receipt: SingleProcessReceipt): void | Promise<void>
  read(identity: SingleProcessIdentity): SingleProcessReceipt | undefined | Promise<SingleProcessReceipt | undefined>
}
export function singleProcessKey(identity: SingleProcessIdentity): string {
  if (!identity || Object.keys(identity).length !== 3 ||
    [identity.taskId, identity.executionId].some(value => typeof value !== 'string' || !value || value.length > 256 || /[\0\r\n]/.test(value))
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity.epoch)) throw new Error('单进程精确身份无效')
  return JSON.stringify([identity.taskId, identity.executionId, identity.epoch])
}
export function assertSingleProcessReceipt(receipt: SingleProcessReceipt, identity: SingleProcessIdentity): void {
  if (!receipt || Object.keys(receipt).some(key => !['version', 'backend', 'identity', 'kind', 'pid', 'exitCode', 'signal', 'closedAt'].includes(key))
    || receipt.version !== 1 || receipt.backend !== 'macos-seatbelt-single'
    || singleProcessKey(receipt.identity) !== singleProcessKey(identity)
    || !['closed', 'not-started'].includes(receipt.kind)
    || (receipt.kind === 'closed' ? !Number.isSafeInteger(receipt.pid) || receipt.pid! <= 0
      || (receipt.exitCode === null) === (receipt.signal === null) : receipt.pid !== undefined || receipt.exitCode !== null || receipt.signal !== null)
    || (receipt.exitCode !== null && (!Number.isInteger(receipt.exitCode) || receipt.exitCode < 0))
    || (receipt.signal !== null && (typeof receipt.signal !== 'string' || !/^SIG[A-Z0-9]+$/.test(receipt.signal)))
    || typeof receipt.closedAt !== 'string' || !Number.isFinite(Date.parse(receipt.closedAt))
    || new Date(receipt.closedAt).toISOString() !== receipt.closedAt) throw new Error('单进程精确关闭回执损坏')
}
/** Never probes or signals a PID. Only the original ChildProcess close/no-start receipt can release. */
export async function recoverSingleProcess(identity: SingleProcessIdentity, journal: SingleProcessTerminationJournal) {
  try {
    const snapshot = { ...identity }
    singleProcessKey(snapshot)
    const receipt = await journal.read(snapshot)
    if (!receipt) return { termination: 'unknown' as const, detail: '缺少原单进程精确持久关闭回执' }
    assertSingleProcessReceipt(receipt, snapshot)
    return { termination: 'confirmed' as const, detail: '原禁 fork 单进程关闭已持久确认' }
  } catch { return { termination: 'unknown' as const, detail: '单进程关闭回执未通过固定身份核对' } }
}
export function assertProcessIsolation(requirements: IsolationRequirements = {}) {
  if (requirements.processes === 'multiple') {
    throw new Error('当前没有可靠终止完整后代的已验隔离器，禁止多进程验证；macOS Seatbelt 不能以进程组清理替代后代监护，Linux/Windows 后端尚未验收')
  }
}
export async function assertIsolationAvailable(requirements: IsolationRequirements = {}) {
  assertProcessIsolation(requirements)
  if (process.platform !== 'darwin') throw new Error('验证隔离暂仅支持 macOS Seatbelt；当前系统没有已验隔离器，禁止回落到宿主裸跑')
  try {
    await exec(sandbox, ['-p', '(version 1)(deny default)(allow process-exec)(deny process-fork)(allow sysctl-read)(allow file-read-metadata)(allow file-read* (literal "/") (subpath "/usr") (subpath "/System"))', '/usr/bin/true'], { timeout: 5000, killSignal: 'SIGKILL' })
  } catch (cause) { throw new Error('macOS 验证隔离器不可用，禁止在宿主裸跑', { cause }) }
}
async function executable(command: string, cwd: string) {
  const candidates = command.includes('/') ? [resolve(cwd, command)]
    : (process.env.PATH ?? '').split(delimiter).filter(p => isAbsolute(p)).map(p => join(p, command))
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return await realpath(candidate) } catch { /* Try the next configured PATH entry. */ }
  }
  throw new Error(`验证程序不可用：${command}`)
}
export interface IsolatedCommand extends IsolationRequirements {
  command: string; args: string[]; cwd: string; scratch: string; signal: AbortSignal
  readPaths?: string[]; forbiddenReadPaths?: string[]; timeoutMs?: number
  onPid?: (pid: number) => void
  beforeSpawn?: () => void | Promise<void>
  execution?: { taskId: string; executionId: string }
  terminationJournal?: SingleProcessTerminationJournal
}
/** 默认拒绝；只读系统运行库/可信验证器，写入仅限本条验证副本与临时目录。 */
export async function runIsolated(input: IsolatedCommand): Promise<{ output: string; exitCode: number; interrupted?: Check['interrupted'] }> {
  input = { ...input, args: [...input.args], readPaths: [...input.readPaths ?? []], forbiddenReadPaths: [...input.forbiddenReadPaths ?? []] }
  if (Boolean(input.execution) !== Boolean(input.terminationJournal)) throw new Error('单进程持久回执必须同时提供执行绑定与 journal')
  const identity = input.execution ? { ...input.execution, epoch: randomUUID() } : undefined
  if (identity) singleProcessKey(identity)
  input.signal.throwIfAborted()
  await assertIsolationAvailable(input)
  const program = await executable(input.command, input.cwd)
  const node = await realpath(process.execPath)
  const reads: string[] = []
  for (const path of input.readPaths ?? []) {
    if (!isAbsolute(path)) throw new Error('验证 readPaths 必须为绝对可信路径')
    const canonical = await realpath(path)
    if ((input.forbiddenReadPaths ?? []).some(p => within(canonical, p) || within(p, canonical))) throw new Error('验证 readPaths 不得涵盖来源仓库、任务成果或台账')
    const stat = await lstat(canonical)
    reads.push(`(${stat.isDirectory() ? 'subpath' : 'literal'} ${quote(canonical)})`)
  }
  // 验证器入口在副本或明确的可信只读位置。宿主源码/状态目录总是拒绝读取。
  reads.push(`(literal ${quote(program)})`, `(literal ${quote(node)})`)
  const profile = [
    '(version 1)(deny default)',
    '(allow process-exec sysctl-read)',
    '(deny process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/bin") (subpath "/usr/bin") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper") (subpath ${quote(input.cwd)}) (subpath ${quote(input.scratch)}) ${reads.join(' ')})`,
    `(allow file-write* (subpath ${quote(input.cwd)}) (subpath ${quote(input.scratch)}) (literal "/dev/null"))`,
    `(deny file-write* (subpath ${quote(join(input.cwd, '.git'))}))`,
    ...(input.forbiddenReadPaths ?? []).map(p => `(deny file-read* file-write* (subpath ${quote(p)}))`),
    '(deny network*)',
  ].join('\n')
  const configs = await mkdtemp(join(input.scratch, 'config-'))
  const userConfig = join(configs, 'user.npmrc'), globalConfig = join(configs, 'global.npmrc')
  await writeFile(userConfig, '', { flag: 'wx', mode: 0o600 })
  await writeFile(globalConfig, '', { flag: 'wx', mode: 0o600 })
  const env = {
    PATH: [...new Set([dirname(node), dirname(program), '/usr/bin', '/bin'])].join(delimiter),
    HOME: input.scratch, TMPDIR: input.scratch, TMP: input.scratch, TEMP: input.scratch,
    XDG_CACHE_HOME: input.scratch, npm_config_cache: join(input.scratch, 'npm'),
    npm_config_userconfig: userConfig, npm_config_globalconfig: globalConfig,
    npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
  }
  await input.beforeSpawn?.()
  input.signal.throwIfAborted()
  if (identity) {
    try { await input.terminationJournal!.reserve({ ...identity }) }
    catch (cause) { throw Object.assign(new Error('验证执行预留回执未确认', { cause }), { unsettled: true }) }
  }
  input.signal.throwIfAborted()
  return new Promise((resolveResult, reject) => {
    const child = spawn(sandbox, ['-p', profile, program, ...input.args], {
      cwd: input.cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = '', bytes = 0, stopped = '', terminationError: unknown
    let interrupted: Check['interrupted']
    let journalError: unknown, startFailed = false
    let persisted = Promise.resolve()
    const kill = () => {
      // Fork is denied by the kernel. Do not signal a reaped/reused PID or claim group cleanup handles detached descendants.
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try { child.kill('SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') terminationError = error }
    }
    const cancel = () => { stopped = '验证已叫停'; interrupted = 'cancelled'; kill() }
    const timer = setTimeout(() => { stopped = '验证超时'; interrupted = 'timeout'; kill() }, input.timeoutMs ?? 120_000)
    input.signal.addEventListener('abort', cancel, { once: true })
    const collect = (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 1_000_000) { stopped = '验证输出超过容量'; interrupted = 'output-limit'; kill(); return }
      output += chunk.toString('utf8')
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', error => { startFailed = true; output += String(error); stopped = '验证启动失败'; interrupted = 'start-failed' })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', cancel)
      void (async () => {
        await persisted
        if (terminationError || journalError) throw terminationError ?? journalError
        if (identity) {
          if (!child.pid && !startFailed) throw new Error('单进程缺少关闭或未启动证据')
          const receipt: SingleProcessReceipt = { version: 1, backend: 'macos-seatbelt-single', identity: { ...identity },
            kind: child.pid ? 'closed' : 'not-started', ...(child.pid ? { pid: child.pid } : {}),
            exitCode: child.pid ? code : null, signal: child.pid ? signal : null, closedAt: new Date().toISOString() }
          assertSingleProcessReceipt(receipt, identity)
          await input.terminationJournal!.closed(receipt)
        }
        resolveResult({ output: output + (stopped ? `\n${stopped}` : ''), exitCode: stopped ? -1 : code ?? -1, ...(interrupted ? { interrupted } : {}) })
      })().catch(cause => reject(Object.assign(new Error('验证进程终止或持久回执未确认', { cause }), { unsettled: true })))
    })
    if (identity && child.pid) {
      const pid = child.pid
      persisted = Promise.resolve().then(() => input.terminationJournal!.started({ ...identity }, pid)).catch(error => {
        journalError = error
        stopped = '验证身份保存失败'
        interrupted = 'start-failed'
        kill()
      })
    }
    try { if (child.pid) input.onPid?.(child.pid) } catch (error) { stopped = `验证身份保存失败：${String(error)}`; interrupted = 'start-failed'; kill() }
    if (input.signal.aborted) cancel()
  })
}
