import { spawn } from 'node:child_process'
import { realpath, lstat, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { assertIsolationAvailable } from './isolation.ts'

/** 非正文哈希的缺失状态；接入 WriteRecord 前须让补偿及 evidence 同时识别。 */
export const deletedFileHash = 'npc:deleted:v1'

export interface ScopedFileRequest {
  cwd: string; path: string; scope: string[]
  action: 'read' | 'write' | 'delete' | 'restore'
  /** delete 不传正文，须提供现存文件的 expectedHash 和 expectedMode。 */
  content?: string | null
  /** restore 接受 deletedFileHash，但必须提供原正文及 restoreMode，且不得覆盖外部新文。 */
  expectedHash?: string | null
  expectedMode?: number
  restoreMode?: number
}
export interface ScopedFileResult { content: string | null; mode?: number }

/** 文件操作在可信单进程沙箱完成，正文不经 argv 或宿主环境变量传递。 */
export async function scopedFile(input: ScopedFileRequest & { signal: AbortSignal }): Promise<ScopedFileResult> {
  input.signal.throwIfAborted()
  await assertIsolationAvailable()
  if (!isAbsolute(input.cwd) || !input.path || isAbsolute(input.path) || input.path.includes('\\') || input.path.includes('\0')
    || input.path.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error('文件路径超出边界')
  const rootNode = await lstat(input.cwd)
  if (!rootNode.isDirectory() || rootNode.isSymbolicLink()) throw new Error('工作区根目录含链接或不是目录，拒绝范围文件操作')
  const cwd = await realpath(input.cwd)
  const canonicalNode = await lstat(cwd)
  if (rootNode.dev !== canonicalNode.dev || rootNode.ino !== canonicalNode.ino) throw new Error('工作区根目录已变化，拒绝范围文件操作')
  const full = resolve(cwd, input.path)
  const path = relative(cwd, full)
  if (!path || !input.scope.some(scope => full === resolve(cwd, scope) || scope.endsWith('/') && full.startsWith(`${resolve(cwd, scope)}/`))) throw new Error('文件不在诏令范围内')
  const node = await realpath(process.execPath)
  const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './file-worker.ts' : './file-worker.js', import.meta.url))
  // Desktop 的 execPath 是 Electron；只开放同包运行框架，不开放整个应用或插件目录。
  const frameworks: string[] = []
  if (process.versions.electron) {
    for (const name of ['Electron Framework', 'Squirrel', 'ReactiveObjC', 'Mantle']) {
      try { frameworks.push(await realpath(resolve(dirname(node), `../Frameworks/${name}.framework`))) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || name === 'Electron Framework') throw error }
    }
  }
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'npc-file-')))
  const quote = (value: string) => JSON.stringify(value)
  const parents: string[] = []
  for (let cursor = dirname(full); cursor !== cwd && cursor !== dirname(cursor); cursor = dirname(cursor)) parents.push(cursor)
  const profile = [
    '(version 1)(deny default)(allow process-exec sysctl-read)(deny process-fork)(deny network*)',
    '(allow file-read-metadata)(allow signal (target same-sandbox))',
    `(allow file-read* (literal "/") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper") (literal ${quote(node)}) ${frameworks.map(path => `(subpath ${quote(path)})`).join(' ')} (literal ${quote(worker)}) (literal ${quote(resolve(dirname(worker), '../package.json'))}) (literal ${quote(resolve(dirname(worker), 'package.json'))}) (literal ${quote(full)}))`,
    ...(input.action === 'read' ? [] : [`(allow file-write* (literal ${quote(full)}) ${parents.map(parent => `(literal ${quote(parent)})`).join(' ')} (literal "/dev/null"))`]),
    `(deny file-read* file-write* (subpath ${quote(join(cwd, '.git'))}))`,
  ].join('\n')
  try {
    input.signal.throwIfAborted()
    return await new Promise<ScopedFileResult>((done, fail) => {
      const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, node, worker], {
        cwd: scratch, env: { PATH: [dirname(node), '/usr/bin', '/bin'].join(delimiter), HOME: scratch, TMPDIR: scratch, LANG: 'en_US.UTF-8',
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        stdio: ['pipe', 'pipe', 'pipe'], shell: false,
      })
      let output = '', diagnostic = '', bytes = 0, stopped: string | undefined
      const stop = (reason: string) => { stopped = reason; if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
      const cancel = () => stop('文件操作已叫停，须核对写入结果')
      const timer = setTimeout(() => stop('文件操作超时，须核对写入结果'), 30_000)
      input.signal.addEventListener('abort', cancel, { once: true })
      child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 8_000_000) stop('文件响应超过容量'); else output += chunk.toString('utf8') })
      child.stderr.on('data', (chunk: Buffer) => { if (diagnostic.length < 16_384) diagnostic += chunk.toString('utf8').slice(0, 16_384 - diagnostic.length) })
      child.stdin.on('error', () => {})
      child.on('error', error => { stopped = error.message })
      child.on('close', code => {
        clearTimeout(timer)
        input.signal.removeEventListener('abort', cancel)
        if (stopped) { fail(new Error(stopped)); return }
        try {
          if (!output.trim()) throw new Error(`范围文件沙箱未返回 JSON（exit=${code ?? 'null'}, signal=${child.signalCode ?? 'none'}）：${diagnostic.trim() || 'stdout 为空'}`)
          const result = JSON.parse(output) as ScopedFileResult & { error?: string }
          if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('范围文件响应无效')
          if (result.error) throw new Error(result.error)
          if (code !== 0 || child.signalCode) throw new Error(`范围文件沙箱执行失败（exit=${code ?? 'null'}, signal=${child.signalCode ?? 'none'}）：${diagnostic.trim() || '未返回诊断'}`)
          if (result.content !== null && typeof result.content !== 'string') throw new Error('范围文件响应无效')
          done(result)
        } catch (error) { fail(new Error(`范围文件操作失败：${error instanceof Error ? error.message : '响应无法解析'}${diagnostic.trim() && !String(error).includes(diagnostic.trim()) ? `；${diagnostic.trim()}` : ''}`)) }
      })
      const { signal: _signal, ...request } = input
      child.stdin.end(JSON.stringify({ ...request, cwd }))
      if (input.signal.aborted) cancel()
    })
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
