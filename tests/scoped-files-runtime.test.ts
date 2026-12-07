import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scopedFile } from '../src/scoped-files.ts'

const exec = promisify(execFile)

test('范围文件worker失败保留退出码、stderr和结构化错误，不以空JSON遮盖启动故障', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'npc-worker-protocol-'))
  try {
    const module = join(dir, 'scoped-files.mjs')
    await build({ entryPoints: [fileURLToPath(new URL('../src/scoped-files.ts', import.meta.url))],
      outfile: module, bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24' })
    const worker = join(dir, 'file-worker.js')
    const loaded = await import(pathToFileURL(module).href) as { scopedFile: typeof scopedFile }
    const input = { cwd: dir, path: 'weather.html', scope: ['weather.html'], action: 'read' as const, signal: new AbortController().signal }
    await writeFile(worker, "process.stderr.write('runtime-library-denied');process.exit(17)")
    await assert.rejects(loaded.scopedFile(input), /未返回 JSON.*exit=17.*runtime-library-denied/)
    await writeFile(worker, "process.stdout.write(JSON.stringify({error:'原文版本已变化'}));process.exitCode=1")
    await assert.rejects(loaded.scopedFile(input), /原文版本已变化/)
    await writeFile(worker, "process.stdout.write('not-json');process.stderr.write('worker-diagnostic')")
    await assert.rejects(loaded.scopedFile(input), /worker-diagnostic/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Desktop实际可执行程序：范围worker读写、CAS、删除和外部路径拒绝', {
  skip: process.platform !== 'darwin' || !process.env.DSH_DESKTOP_EXECUTABLE ? '未提供Desktop可执行程序' : false,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'npc-electron-worker-'))
  try {
    const scoped = fileURLToPath(new URL('../src/scoped-files.ts', import.meta.url))
    await build({
      stdin: { contents: `
        import assert from 'node:assert/strict'
        import { createHash } from 'node:crypto'
        import { scopedFile } from ${JSON.stringify(scoped)}
        const cwd = process.argv[2]
        const request = {cwd, path:'weather.html', scope:['weather.html'], signal:new AbortController().signal}
        assert.equal((await scopedFile({...request,action:'read'})).content,null)
        const content = '天气晴朗 ☀️'
        await scopedFile({...request,action:'write',content,expectedHash:null})
        const read = await scopedFile({...request,action:'read'})
        assert.equal(read.content,content)
        await assert.rejects(scopedFile({...request,action:'write',content:'冲突',expectedHash:null}),/版本已变化/)
        await assert.rejects(scopedFile({...request,path:'outside.txt',action:'read'}),/诏令范围/)
        await scopedFile({...request,action:'delete',expectedHash:createHash('sha256').update(content).digest('hex'),expectedMode:read.mode})
        assert.equal((await scopedFile({...request,action:'read'})).content,null)
        process.stdout.write('desktop-worker-ok')
      `, resolveDir: dir, sourcefile: 'desktop-worker.ts', loader: 'ts' },
      outfile: join(dir, 'probe.mjs'), bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24',
    })
    await build({ entryPoints: [fileURLToPath(new URL('../src/file-worker.ts', import.meta.url))],
      outfile: join(dir, 'file-worker.js'), bundle: true, packages: 'external', platform: 'node', format: 'esm', target: 'node24' })
    const result = await exec(process.env.DSH_DESKTOP_EXECUTABLE!, [join(dir, 'probe.mjs'), dir], {
      env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30_000,
    })
    assert.equal(result.stdout, 'desktop-worker-ok')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
