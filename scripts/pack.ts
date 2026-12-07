import { spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const npmCli = process.env.npm_execpath
if (!npmCli) throw new Error('请使用 npm run pack 打包')

const staging = await mkdtemp(join(tmpdir(), 'onenpc-pack-'))
try {
  // npm run pack 已通过 prepack 构建，内部打包不重复运行生命周期脚本。
  const result = spawnSync(process.execPath, [npmCli, 'pack', '--ignore-scripts', '--pack-destination', staging], {
    cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    throw result.error ?? new Error(`打包失败：${result.signal ?? result.status}`)
  }
  const archives = (await readdir(staging)).filter(file => file.endsWith('.tgz'))
  if (archives.length !== 1) throw new Error('打包未生成唯一安装包')
  const output = join(root, 'dsh-supernpc.tgz')
  await copyFile(join(staging, archives[0]), output)
  console.log(`已生成 ${basename(output)}，覆盖此前的安装包`)
} finally {
  await rm(staging, { recursive: true, force: true })
}
