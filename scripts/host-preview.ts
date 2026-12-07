import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const runtime = process.env.NPC_RUNTIME_DIR ? resolve(process.env.NPC_RUNTIME_DIR) : resolve(root, '.runtime')
await mkdir(runtime, { recursive: true })
const patch = resolve(runtime, 'preview.patch.yml')
await writeFile(patch, JSON.stringify([{ insert: [
  { id: 'preset-onenpc-empty', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'onenpc-empty', plugins: [] } },
  { id: 'dsh-supernpc', name: pathToFileURL(resolve(root, 'dist/index.js')).href },
] }]))
const child = spawn(process.execPath, [
  resolve(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'),
  '--profile', 'npc-check', '--from-default-profile', 'web',
  '--patch', patch, '--no-open', '--port', process.env.NPC_PORT ?? '4327',
], { cwd: root, env: { ...process.env, DSH_HOME: resolve(runtime, 'home') } })
const redact = (text: string) => text.replace(/([?&](?:token|key|auth)=)[^&\s]+/gi, '$1[redacted]')
for (const stream of [child.stdout, child.stderr]) stream!.on('data', async (data: Buffer) => {
  const text = data.toString()
  const url = text.match(/dsh web:\s*(https?:\/\/\S+)/)?.[1]
  if (url) {
    await writeFile(resolve(runtime, 'preview-url'), url, { mode: 0o600 })
    console.log('隔离宿主入口已就绪；认证地址仅保存到隔离运行目录')
  }
  process.stdout.write(redact(text))
})
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
child.on('exit', code => { process.exitCode = code ?? 1 })
