import { readFile, writeFile } from 'node:fs/promises'
import { adaptRolePrompts } from './role-prompt-adaptation.ts'

export async function generateAdaptedRolePrompts() {
  const source = JSON.parse(await readFile(new URL('../src/role-prompts.json', import.meta.url), 'utf8'))
  const data = adaptRolePrompts(source)
  await writeFile(new URL('../src/role-prompts-adapted.json', import.meta.url), JSON.stringify(data, null, 2) + '\n')
  await writeFile(new URL('../docs/ui-prototype/role-prompts.js', import.meta.url),
    `// 由 scripts/adapt-role-prompts.ts 生成，原文归档与当前适配默认分开。\nwindow.NPCRolePrompts = ${JSON.stringify({ ...data, originals: source.roles })}\n`)
  console.log(`已逐条适配 ${Object.keys(data.roles).length} 份角色规程，源版本 ${data.commit}`)
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  await generateAdaptedRolePrompts()
}
