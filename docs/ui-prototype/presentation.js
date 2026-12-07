/* 原型与正式面板共用的展示定义；不读取台账、存储或执行模拟任务。 */
(() => {
  const designs = [
    { id: 'paper', n: '02', name: '宣纸朱批', theme: 'light', tag: '朝廷感更强', title: '御前 · 诏令簿', subtitle: '旨意有来处，承办有章法，交旨有凭据。', description: '宣纸暖底、朱砂印记与宋体标题；默认以办旨工作台逐旨查阅概览与奏卷。', composition: 'E 办旨工作台', font: '宋体 / 苹方', primary: '#a13a2c', bg: '#f6f0e5', surface: '#fffaf1', text: '#342e29', muted: '#706457', line: '#dacbb7' },
    { id: 'celadon', n: '03', name: '青瓷极简', theme: 'light', tag: '轻盈卡片', title: '今日朝务', subtitle: '留白看全局，异常看细节。', description: '浅青瓷底、圆角卡片与简洁状态；默认以办旨工作台优先查看待裁事项。', composition: 'E 办旨工作台', font: '黑体 / Avenir Next', primary: '#287563', bg: '#eef5f1', surface: '#fbfdfb', text: '#223b35', muted: '#58756c', line: '#d5e4dc' },
    { id: 'inkstone', n: '05', name: '玄墨铜版', theme: 'dark', tag: '沉稳而有层次', title: '一道旨意。\n全程有据。', subtitle: '对外一个 NPC，对内一个朝廷。', description: '炭黑底、铜色细节与宋体题头；默认铺开流程画布，逐节点查阅证据。', composition: 'C 流程主画布', font: '宋体 / 冬青黑体', primary: '#dfae8c', bg: '#19191b', surface: '#242427', text: '#f0ede8', muted: '#b4ada4', line: '#434044' },
  ]
  const layouts = [
    { id: 'recommended', n: 'E', name: '办旨工作台 · 推荐', description: '待裁优先，奏卷按状态呈现当前结论；成果、核验与本轮流程逐层查阅。', fit: '推荐方案 · 异常与证据优先' },
    { id: 'canvas', n: 'C', name: '流程主画布', description: '顶部横向切换旨意，中部铺开办旨流程，底部核对原文、验收与近日记事。', fit: '追踪流转 · 核对证据' },
  ]
  const shells = [
    { id: 'local', n: '03', name: '内容内筛选', description: '全部、在办、待裁、交旨、封存同级切换，搜索独立一行。' },
  ]
  function appearance(value, esc) {
    const design = designs.find(d => d.id === value.design) || designs[0]
    const layout = layouts.find(l => l.id === value.layout) || layouts[0]
    const theme = value.theme || design.theme
    const disabled = value.saving ? ' disabled' : ''
    return `<label for="design-choice">主题</label><select id="design-choice"${disabled}>${designs.map(d => `<option value="${d.id}"${d === design ? ' selected' : ''}>${d.name}</option>`).join('')}</select><label for="layout-choice">布局</label><select id="layout-choice"${disabled}>${layouts.map(l => `<option value="${l.id}"${l === layout ? ' selected' : ''}>${l.name}</option>`).join('')}</select><label for="appearance-theme-choice">明暗</label><select id="appearance-theme-choice"${disabled}><option value="light"${theme === 'light' ? ' selected' : ''}>浅色</option><option value="dark"${theme === 'dark' ? ' selected' : ''}>深色</option></select><p id="design-caption" class="field-help">${esc(design.name)} · ${esc(layout.name)}</p><p id="appearance-error" class="form-error" role="alert"></p>`
  }
  function board(s, h, value) {
    const design = designs.find(d => d.id === value.design) || designs[0]
    const layout = layouts.find(l => l.id === value.layout) || layouts[0]
    return layout.id === 'recommended' ? window.NPCRecommended.board(s, h) : window.NPCLayoutBoard(s, h, design, layout)
  }
  window.NPCDesigns = designs
  window.NPCLayouts = layouts
  window.NPCShells = shells
  window.NPCPresentation = { designs, layouts, shells, appearance, board }
})()
