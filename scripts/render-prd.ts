import { readFile, writeFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const source = await readFile(new URL('docs/PRD.md', root), 'utf8')
const revisionDate = source.match(/修订日期：(\d{4}-\d{2}-\d{2})/)?.[1]?.replaceAll('-', '.') ?? '未标修订日期'
const escape = (text: string) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
function inline(text: string) {
  return escape(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
}
const lines = source.split('\n')
const nav = []
const output = []
for (let i = 0; i < lines.length; i++) {
  const line = lines[i]
  if (!line.trim()) continue
  if (line.startsWith('```')) {
    const body = []
    while (++i < lines.length && !lines[i].startsWith('```')) body.push(lines[i])
    output.push(`<pre>${escape(body.join('\n'))}</pre>`)
  } else if (/^#{1,3} /.test(line)) {
    const level = line.match(/^#+/)![0].length
    const text = line.slice(level + 1)
    const id = `section-${i + 1}`
    if (level === 2) nav.push(`<a href="#${id}">${escape(text)}</a>`)
    output.push(`<h${level} id="${id}">${inline(text)}</h${level}>`)
  } else if (line.startsWith('|')) {
    const table = [line]
    while (i + 1 < lines.length && lines[i + 1].startsWith('|')) table.push(lines[++i])
    const rows = table.filter((row) => !/^\|\s*:?-{3,}/.test(row))
    const cells = (row: string, tag: 'th' | 'td') => row.slice(1, -1).split('|').map((cell) => `<${tag}>${inline(cell.trim())}</${tag}>`).join('')
    output.push(`<div class="table-scroll" tabindex="0" role="region" aria-label="需求表格"><table><thead><tr>${cells(rows[0], 'th')}</tr></thead><tbody>${rows.slice(1).map((row) => `<tr>${cells(row, 'td')}</tr>`).join('')}</tbody></table></div>`)
  } else if (line.startsWith('> ')) {
    output.push(`<aside class="note">${inline(line.slice(2))}</aside>`)
  } else {
    const paragraph = [line]
    while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#|> |\||```)/.test(lines[i + 1])) paragraph.push(lines[++i])
    output.push(`<p>${inline(paragraph.join(' '))}</p>`)
  }
}

const demo = `
<section class="demo" aria-labelledby="demo-title">
  <div class="eyebrow">FR-01 · FR-05～09 / 目标交互</div>
  <h2 id="demo-title">一次委托，看到结果与停因</h2>
  <p>以下为需求交互示意，仅使用虚拟数据，不调用模型、不执行任务、不代表当前插件已实现。可切换成功、封驳及能力缺失路径，点击节点查看证据。</p>
  <form id="submit">
    <label for="request">委托内容</label>
    <input id="request" value="/npc 在工作目录新增 hello.txt，并验证内容" autocomplete="off">
    <div class="form-row">
      <label for="scenario">路径</label>
      <select id="scenario"><option value="success">真实证据齐全</option><option value="reject">封驳后重做</option><option value="missing">施工能力缺失</option><option value="restart">重启后状态待核</option><option value="evidence">评审证据缺失</option></select>
      <button type="submit">预览受理结果</button>
      <button id="reset" type="button" class="secondary">恢复空看板</button>
    </div>
  </form>
  <div id="feedback" role="status" aria-live="polite">尚无任务。提交一次需求可预览回执。</div>
  <div id="task" hidden>
    <div class="task-top"><strong>DEMO-001 · 示例任务</strong><span id="badge"></span></div>
    <div id="nodes" class="nodes" aria-label="可查看的任务节点"></div>
    <div id="detail" class="detail" aria-live="polite"></div>
    <button id="recover" class="secondary" type="button" hidden>预览补齐条件后恢复</button>
  </div>
</section>`

const script = `
const $ = (id) => document.getElementById(id);
const paths = {
  success: {badge:'已交付', message:'FR-07：实际文件、独立验证和逐项验收齐全，已保存交付报告。', nodes:['施工 · 完成','初审 · 通过','验收 · 通过','交付 · 完成'], details:['版本 v1：hello.txt；实际内容快照可访问。','审查对象 v1；独立验证：读取文件并比对内容，结果通过。','条目 A1：新增文件；A2：内容验证；均通过并关联 v1 证据。','报告：文件 hello.txt，版本 v1；提交未授权，交付文件与验证证据。']},
  reject: {badge:'重做后交付', message:'FR-06：初审发现内容不符，携封驳原文重做并针对 v2 再审。', nodes:['施工 v1 · 被否','封驳 · 留痕','重做 v2 · 完成','再审与交付 · 通过'], details:['v1 不满足 A2，旧版通过结论不能复用。','刑部封驳：文件内容不符合验收 A2。原文、来源、时间与版本保存。','重做简报：本轮目标 + 最新诏令 + A1/A2 状态 + 本轮封驳原文。新产物 v2。','刑部针对 v2 独立验证通过；逐项验收通过；历史封驳保留。']},
  missing: {badge:'已停机', message:'FR-02：任务已受理，缺少子会话执行能力，未开始施工。', nodes:['受理 · 已保存','施工 · 阻塞'], details:['任务与需求保留，能力缺失不能变成模拟施工成功。','停因：无法创建执行子会话。恢复条件：宿主执行能力可用。无需重新输入需求。']},
  restart: {badge:'状态待核 · 停机', message:'FR-08：重启后无法确认旧执行是否仍在运行，阻止重复派发。', nodes:['受理 · 已保存','施工 · 待核','对账 · 未决'], details:['原需求、基线及派发记录保留。','持久记录为在办，但内存句柄缺失，不能直接重派。','先核对真实会话与产物。确定中断后才可恢复；已完成则补证据。']},
  evidence: {badge:'已停机', message:'FR-05：缺少新文件正文和独立验证结果，不能凭回奏或摘要放行。', nodes:['施工 · 有回奏','初审 · 缺证据'], details:['执行者声称已完成，但只保存了新增文件路径。','补齐正文/快照、被审版本与可复现输出，再开始质量裁决。']}
};
let path;
function show(key) {
  path = paths[key];
  $('task').hidden = false;
  $('badge').textContent = path.badge;
  $('feedback').textContent = path.message;
  $('nodes').replaceChildren();
  path.nodes.forEach((name, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'node';
    button.textContent = name;
    button.addEventListener('click', () => {
      $('detail').textContent = path.details[index];
      [...$('nodes').children].forEach((child) => child.setAttribute('aria-pressed', String(child === button)));
    });
    button.setAttribute('aria-pressed', String(index === 0));
    $('nodes').appendChild(button);
  });
  $('detail').textContent = path.details[0];
  $('recover').hidden = !['missing','restart','evidence'].includes(key);
}
$('submit').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!$('request').value.trim()) {
    $('feedback').textContent = 'FR-01：需求为空，请填写需求；不建单、不启动调用。';
    $('task').hidden = true;
    return;
  }
  show($('scenario').value);
});
$('reset').addEventListener('click', () => {
  $('task').hidden = true;
  $('feedback').textContent = '尚无任务。提交一次需求可预览回执。';
});
$('recover').addEventListener('click', () => {
  show('success');
  $('feedback').textContent = 'FR-08：示意条件已补齐并完成对账，从未完成环节恢复，保留历史停机记录。';
});`

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-supernpc · 产品需求文档</title>
<style>
:root{color-scheme:light;--ink:#172c30;--muted:#567076;--paper:#f5f7f4;--line:#d9e2dd;--accent:#146653}
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:24px}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.8 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
.shell{display:grid;grid-template-columns:255px minmax(0,1fr);max-width:1480px;margin:auto}nav{position:sticky;top:0;height:100vh;padding:42px 26px;border-right:1px solid var(--line);overflow:auto}nav .brand{font-size:22px;font-weight:750;margin-bottom:8px}nav a{display:block;margin:12px 0;color:var(--muted);font-size:14px;text-decoration:none}nav a:hover{color:var(--accent)}
main{min-width:0;padding:48px 55px 90px}a{color:var(--accent);text-underline-offset:4px}h1{font-size:36px;line-height:1.3;margin:0 0 28px;letter-spacing:-1px}h2{font-size:25px;margin:50px 0 18px;padding-top:10px;border-top:1px solid var(--line)}h3{font-size:20px;margin:32px 0 14px}p{margin:14px 0}.note{font-size:14px;border-left:3px solid #9bbcaf;padding:9px 17px;margin:8px 0;background:#eaf1ec;color:var(--muted)}.eyebrow{font-size:12px;letter-spacing:1px;color:var(--accent);font-weight:700}
.table-scroll{overflow-x:auto;margin:20px 0;background:white;border:1px solid var(--line);border-radius:10px}table{width:100%;border-collapse:collapse;min-width:580px;font-size:14px}th,td{text-align:left;vertical-align:top;padding:12px 16px;border-bottom:1px solid var(--line)}th{background:#eaf1ec;font-weight:650}tr:last-child td{border-bottom:0}code{background:#e6ece8;padding:2px 5px;border-radius:4px;font-size:.9em;overflow-wrap:anywhere}pre{font:13px/1.8 ui-monospace,monospace;padding:22px;background:#193d36;color:#e9f3ed;border-radius:12px;overflow:auto}
.demo{background:white;border:1px solid var(--line);padding:28px;border-radius:16px;margin:40px 0}.demo h2{border:0;padding:0;margin:8px 0}.demo p{font-size:14px;color:var(--muted)}label{font-size:14px;font-weight:600}input,select,button{font:inherit}input{display:block;width:100%;padding:12px;border:1px solid var(--line);border-radius:8px;margin:8px 0 12px}select{min-width:180px;background:white;border:1px solid var(--line);border-radius:7px;padding:8px}.form-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}button{cursor:pointer;border:1px solid var(--accent);border-radius:8px;background:var(--accent);color:white;padding:8px 13px;font-size:14px}button:hover{filter:brightness(.94)}.secondary{background:white;color:var(--accent)}:focus-visible{outline:3px solid #d1a535;outline-offset:3px}
#feedback{margin-top:18px;padding:14px;border-radius:8px;background:#f0f5f1;font-size:14px}.task-top{display:flex;justify-content:space-between;gap:16px;margin-top:20px}#badge{font-size:13px;color:var(--accent)}.nodes{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0}.node{background:white;color:var(--ink);border-color:var(--line)}.node[aria-pressed=true]{background:#e4f0e8;border-color:var(--accent)}.detail{padding:18px;background:#f5f7f4;border-radius:8px;min-height:85px;font-size:14px}#recover{margin-top:16px}
footer{margin-top:50px;font-size:13px;color:var(--muted)}@media(max-width:950px){.shell{display:block}nav{position:static;height:auto;padding:20px;border:0;border-bottom:1px solid var(--line)}nav a{display:inline-block;margin:5px 12px 5px 0}main{padding:28px 20px 55px}h1{font-size:29px}.demo{padding:18px}}@media print{nav,.demo{display:none}.shell{display:block}main{padding:0}body{background:white;font-size:11px}h2{break-after:avoid}.table-scroll{overflow:visible}table{min-width:0}.note{background:none}pre{white-space:pre-wrap;color:black;background:white}a{color:inherit}}
</style></head><body><div class="shell">
<nav aria-label="文档目录"><div class="brand">dsh-supernpc</div><div class="eyebrow">产品需求 / ${revisionDate}</div><a href="#demo-title">交互示意</a>${nav.join('')}<a href="PRD.md">Markdown 权威正文</a></nav>
<main><div class="eyebrow">对外一个 NPC，对内一个朝廷</div>${demo}${output.join('\n')}<footer>由 docs/PRD.md 生成 · 交互为目标行为示意 · 零外部资源依赖</footer></main>
</div><script>${script}</script></body></html>`
await writeFile(new URL('docs/PRD.html', root), html)
console.log(`已生成 docs/PRD.html：${lines.length} 行正文、${nav.length} 个章节、5 条交互路径。`)
