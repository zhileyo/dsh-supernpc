import { basename } from 'node:path'

/** 仅诊断明确的内联子进程调用，不把任意正文中的单词当能力声明。 */
export function inlineChildProcess(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (!['-e', '--eval', '-p', '--print'].includes(args[i]!)) continue
    const code = args[++i] ?? ''
    if (/(?:require\s*\(\s*['"](?:node:)?child_process['"]|from\s*['"](?:node:)?child_process['"]|import\s*\(\s*['"](?:node:)?child_process['"])/.test(code)) return true
  }
  return false
}
/** 按 Node CLI 的参数边界判断；代码字符串和 -- 后的文件参数不解释为选项。 */
export function needsProcessSupervisor(command: string, args: readonly string[]): boolean {
  if (['npm', 'pnpm', 'yarn', 'bun', 'uv'].includes(basename(command))) return true
  let test = false, isolation: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') break
    if (['-e', '--eval', '-p', '--print'].includes(arg)) { i++; continue }
    if (arg === '--run' || arg.startsWith('--run=') || arg === '--watch' || arg.startsWith('--watch-')) return true
    if (arg === '--test') test = true
    if (arg === '--test-isolation') isolation = args[++i]
    else if (arg.startsWith('--test-isolation=')) isolation = arg.slice('--test-isolation='.length)
  }
  return test && isolation !== 'none'
}
