import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// 一套界面来源：直接打包设计原型的样式和纯渲染器，剔除 mock/API/模拟派发。
export async function uiDocument(entry = new URL('../docs/ui-prototype/variant.html', import.meta.url)) {
  const base = new URL('.', entry)
  let html = await readFile(entry, 'utf8')
  const runtime = await build({
    entryPoints: [fileURLToPath(new URL('../src/ui-runtime.ts', import.meta.url))],
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022', write: false,
  })
  // 入口就是资源清单，保持 CSS 覆盖和渲染器依赖顺序；仅替换模拟边界。
  const styles = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g)]
  const sources = [...html.matchAll(/<script\b[^>]*src="([^"]+)"[^>]*><\/script>/g)]
  const local = (file: string, extension: string) => {
    if (!new RegExp(`^[a-z0-9-]+\\.${extension}$`, 'i').test(file)) throw new Error(`界面资源必须位于原型目录：${file}`)
    return new URL(file, base)
  }
  const css: string[] = []
  for (const [, file] of styles) css.push(await readFile(local(file!, 'css'), 'utf8'))
  const scripts: string[] = []
  let adapted = false
  for (const [, file] of sources) {
    if (file === 'mock.js') {
      scripts.push(runtime.outputFiles[0].text)
      adapted = true
      continue
    }
    if (['records.js', 'variants.js', 'api.js', 'role-prompts.js'].includes(file!)) continue
    let source = await readFile(local(file!, 'js'), 'utf8')
    // 仅转换源文件内的固定演示文案，不处理任务数据或公文正文。
    const copy: [string, string][] = [
      ['示例图不代表真实宿主已执行。', '节点来自实际办差档案。'],
      ['示例成果与核验仅用于原型演示。', '成果与核验取自宿主档案。'],
      ['成果与核验仅用于原型演示', '成果与核验来自宿主档案'],
      ['原型模拟输出，未实际运行命令。', '保存实际命令的退出码与输出，并保留独立评审原文。'],
      ['以下为模拟交旨记录', '以下为交旨记录'],
      ['示例输出已记录', '办差输出已记录'],
      ['流程仅为原型模拟', '流程来自实际办差'],
      ['条模拟记录', '条记录'],
      ['已生成模拟记录文件', '档案已生成'],
      [' · 模拟证据', ' · 版本证据'],
      [' · 模拟档案', ' · 实际档案'],
      [' · 模拟', ''],
      ['`${id}-原型档案.json`', '`${id.slice(0, 8)}.json`'],
      ['`${id}-模拟交付报告.md`', '`${id.slice(0, 8)}.md`'],
      ['\\n\\n原型模拟记录，未实际执行。', ''],
      ['三省六部-原型审计.json', '起居注.json'],
    ]
    for (const [before, after] of copy) source = source.replaceAll(before, after)
    scripts.push(source)
  }
  if (!adapted) throw new Error('原型入口缺少正式 API 适配位置')
  for (const [tag] of [...styles, ...sources]) html = html.replace(tag, '')
  html = html
    .replace('<title>三省六部 · 模拟原型</title>', '<title>三省六部</title>')
    .replace('依据 PRD · 02 / 03 / 05', '02 / 03 / 05 · 宿主台账')
    .replace('</head>', `<style>${css.join('\n')}</style></head>`)
  const script = scripts.join('\n;\n').replaceAll('</script', '<\\/script')
  return html.replace('</body>', `<script>${script}</script></body>`)
}
