import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const excluded = new Set(['.git', 'node_modules', '.runtime'])
const privateName = (name: string) => name === '.env' || name.startsWith('.env.') && !/\.(?:example|sample|template)$/.test(name)
  || ['.npmrc', '.pypirc', '.netrc', '.ssh', 'state.sqlite'].includes(name) || /\.(?:pem|key|p12|pfx)$/.test(name)
function target(root: string, path: string) {
  if (!path || isAbsolute(path) || path.includes('\\') || path.split('/').some(p => p === '..' || excluded.has(p) || privateName(p))) {
    throw new Error('调查路径必须位于项目内，不能读取 Git、依赖或运行台账目录')
  }
  const full = resolve(root, path)
  const part = relative(root, full)
  if (part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part)) throw new Error('调查路径越界')
  return full
}
async function plain(root: string, path: string) {
  if (await realpath(root) !== root) throw new Error('调查工作目录身份变化')
  let current = root
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw new Error('调查不跟随符号链接')
  }
  if (await realpath(path) !== path) throw new Error('调查路径身份变化')
}

/** 调查读取与施工写范围分离；只接项目内普通文件，不跟随链接、不执行项目代码。 */
export async function inspectProject(root: string, request: { action: 'list' | 'read' | 'search'; path: string; query?: string }, signal: AbortSignal) {
  signal.throwIfAborted()
  root = await realpath(root)
  const full = target(root, request.path)
  await plain(root, full)
  if (request.action === 'read') {
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_000_000) throw new Error('调查只读有界普通文件')
      const bytes = await handle.readFile()
      signal.throwIfAborted()
      await plain(root, full)
      const after = await handle.stat()
      const named = await lstat(full)
      if (stat.dev !== named.dev || stat.ino !== named.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) {
        throw new Error('调查文件在读取期间变化，请重读')
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } finally { await handle.close() }
  }
  if (request.action === 'search' && (!request.query || request.query.length > 1000)) throw new Error('搜索需要非空的字面关键词')
  const entries: { path: string; type: string; line?: number; text?: string }[] = []
  let visited = 0
  let bytes = 0
  let truncated = false
  const walk = async (directory: string) => {
    await plain(root, directory)
    for (const item of await readdir(directory, { withFileTypes: true })) {
      signal.throwIfAborted()
      if (excluded.has(item.name) || privateName(item.name) || item.isSymbolicLink()) continue
      if (++visited > 2000 || entries.length >= 200 || bytes >= 4_000_000) { truncated = true; return }
      const file = join(directory, item.name)
      const path = relative(root, file).split(sep).join('/')
      if (request.action === 'list') entries.push({ path, type: item.isDirectory() ? 'directory' : 'file' })
      else if (item.isDirectory()) await walk(file)
      else if (item.isFile()) {
        const stat = await lstat(file)
        if (stat.size > 256_000 || stat.nlink !== 1) continue
        bytes += stat.size
        let content: string
        try { content = await inspectProject(root, { action: 'read', path }, signal) as string }
        catch (error) {
          if (error instanceof TypeError) continue
          throw error
        }
        const lines = content.split('\n')
        for (let line = 0; line < lines.length; line++) {
          if (lines[line]!.includes(request.query!)) {
            entries.push({ path, type: 'match', line: line + 1, text: lines[line]!.slice(0, 500) })
            if (entries.length >= 200) { truncated = true; return }
          }
        }
      }
    }
  }
  await walk(full)
  return JSON.stringify({ entries, truncated })
}
