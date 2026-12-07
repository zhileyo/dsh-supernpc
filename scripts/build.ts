import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'
import { uiDocument } from './ui-document.ts'

await mkdir(new URL('../dist/', import.meta.url), { recursive: true })
await build({
  entryPoints: ['src/index.ts', 'src/file-worker.ts'], outdir: 'dist', bundle: true, packages: 'external',
  platform: 'node', format: 'esm', target: 'node24', sourcemap: true,
})
await build({
  entryPoints: ['src/client.ts'], outfile: 'dist/client.js', bundle: true,
  platform: 'browser', format: 'iife', target: 'es2022',
  define: { __NPC_DOCUMENT__: JSON.stringify(await uiDocument()) },
})
