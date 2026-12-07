import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { generateAdaptedRolePrompts } from './adapt-role-prompts.ts'

// 显式维护操作；运行插件不读取相邻参考仓库。
const source = resolve(process.argv[2] ?? '../x/.cnb/settings.yml')
const lines = (await readFile(source, 'utf8')).split('\n')
if (lines.at(-1) === '') lines.pop()
const roles: Record<string, { prompt: string; sha256: string }> = {}
let id = ''
for (let i = 0; i < lines.length; i++) {
  const name = /^    - name: (.+)$/.exec(lines[i]!)
  if (name) id = name[1]!.trim()
  if (!/^      prompt: \|\+$/.test(lines[i]!)) continue
  const body: string[] = []
  while (++i < lines.length && (!lines[i]!.trim() || lines[i]!.startsWith('        '))) {
    body.push(lines[i]!.startsWith('        ') ? lines[i]!.slice(8) : '')
  }
  i--
  const prompt = body.join('\n') + '\n'
  if (!id || !prompt.includes(id) || roles[id]) throw new Error(`源角色结构异常：${id}`)
  roles[id] = { prompt, sha256: createHash('sha256').update(prompt).digest('hex') }
}
if (Object.keys(roles).length !== 12) throw new Error('源角色数量不是 12')
const data = { source: '.cnb/settings.yml', commit: execFileSync('git', ['rev-parse', 'HEAD'],
  { cwd: dirname(dirname(source)), encoding: 'utf8' }).trim(), roles }
await writeFile(new URL('../src/role-prompts.json', import.meta.url), JSON.stringify(data, null, 2) + '\n')
await generateAdaptedRolePrompts()
console.log(`已迁入 ${Object.keys(roles).length} 份完整角色提示词，源版本 ${data.commit}`)
