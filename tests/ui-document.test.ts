import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { uiDocument } from '../scripts/ui-document.ts'

test('正式面板沿用原型入口的资源与顺序，后续新增渲染器不被漏包', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'onenpc-ui-source-'))
  try {
    await cp(new URL('../docs/ui-prototype/', import.meta.url), directory, { recursive: true })
    const entry = join(directory, 'variant.html')
    const source = await readFile(entry, 'utf8')
    await writeFile(join(directory, 'extra.css'), '.source-sync-marker { color: #123456 }')
    await writeFile(join(directory, 'extra.js'), 'window.NPCSourceSyncMarker = true')
    await writeFile(entry, source
      .replace('<link rel="stylesheet" href="viewport.css">', '<link rel="stylesheet" href="viewport.css">\n<link rel="stylesheet" href="extra.css">')
      .replace('<script defer src="app.js"></script>', '<script defer src="extra.js"></script>\n<script defer src="app.js"></script>'))
    const html: string = await Reflect.apply(uiDocument, undefined, [pathToFileURL(entry)])
    assert.ok(html.includes('.source-sync-marker { color: #123456 }'), '入口新增的样式未进入正式面板')
    assert.ok(html.includes('window.NPCSourceSyncMarker = true'), '入口新增的渲染器未进入正式面板')
    assert.ok(html.indexOf('window.NPCSourceSyncMarker = true') < html.indexOf('const state = { data: NPCAPI.read()'), '渲染器加载顺序发生变化')
    assert.doesNotMatch(html, /<link rel="stylesheet"|<script defer src=/)
    assert.doesNotMatch(html, /NPCPrototypeStorageKey|dsh-(?:supernpc|onenpc)-ui-variant-|原型状态可用性|let seed/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
