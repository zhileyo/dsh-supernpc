import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planOrder, decree, reviewOrder, rebuttal, dispatchReport, proposalOf } from '../src/documents.ts'
import type { Plan, Task } from '../src/domain.ts'

function task(): Task {
  return {
    id: '0f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f', revision: 3, source: 's:m1', sessionId: 's',
    text: '生成一个本地天气的 HTML', cwd: '/repo', status: 'running', createdAt: '2026-11-21T05:00:00Z',
    archived: false, round: 2, calls: 3, steps: 4, rejections: 1, grade: 'S0', plan: plan(),
    attempts: [], artifacts: [], checks: [], reviews: [], proposals: [], negative: [],
  }
}

function plan(): Plan {
  return {
    kind: 'change', factors: { files: 1 }, scope: ['weather.html'], budget: 1,
    criteria: [{ id: 'ac1', text: '浏览器打开即显示天气面板' }],
    checks: [{ id: 'c1', command: 'node', args: ['scripts/check.mjs'] }],
  }
}

test('立项诏令写明自主拟定检查及可选环境', () => {
  const text = planOrder({ task: task(), allowed: [{ command: 'node', args: ['scripts/check.mjs'] }] })
  assert.match(text, /相对工作目录的路径/)
  assert.match(text, /node scripts\/check\.mjs/)
  assert.match(text, /按验收标准拟定/)
  assert.match(text, /不许|不得/)
  assert.match(planOrder({ task: task(), allowed: [] }), /无需用户预先配置/)
})

test('施工诏令给出范围、b_t、验收标准与前轮封驳', () => {
  const text = decree({
    task: task(), plan: plan(), cwd: '/repo',
    rejected: [{ role: 'review', attemptId: 'a1', version: 'v1', verdict: 'reject', body: '正文不够', items: [], reasons: ['补测试'] }],
    failures: [], negative: [{ at: '2026-11-21T05:10:00Z', round: 1, reason: '越界改动 3 个文件' }],
  })
  assert.match(text, /【诏令 #TASK-0f1e2d3c】第 2 轮/)
  assert.match(text, /本轮可捆绑编辑数 b_t：1/)
  assert.match(text, /weather\.html/)
  assert.match(text, /ac1 浏览器打开即显示天气面板/)
  assert.match(text, /补测试/)
  assert.match(text, /越界改动 3 个文件/)
  assert.match(text, /【回奏】/)
})

test('评审诏令只认成果与验证引用，封驳给出可行动要求', () => {
  const review = { role: 'review' as const, attemptId: 'a9', version: 'v9', verdict: 'reject' as const, body: '缺证据', items: [], reasons: ['补一条可复现命令'] }
  const text = reviewOrder({ task: task(), role: 'review', artifact: { id: 'v9', hash: 'h', attemptId: 'a8', files: [], diff: '' }, checks: [], reviews: [] })
  assert.match(text, /artifact:v9/)
  assert.match(text, /只允许引用/)
  const sealed = rebuttal({ task: task(), review })
  assert.match(sealed, /【封驳 #TASK-0f1e2d3c】/)
  assert.match(sealed, /补一条可复现命令/)
  assert.match(sealed, /要求/)
})

test('交旨回奏按源制度字段给出，并保留机器证据与施工方案提取', () => {
  const report = dispatchReport({
    task: task(), cwd: '/repo',
    artifact: { id: 'v9', hash: 'abc123', attemptId: 'a8', files: [{ path: 'weather.html', content: '<html>' }], diff: '' },
    checks: [{ id: 'c1', command: 'node', args: ['scripts/check.mjs'], version: 'v9', output: '', exitCode: 0, at: '2026-11-21T05:20:00Z' }],
    reviews: [{ role: 'review', attemptId: 'a9', version: 'v9', verdict: 'pass', body: '通过', items: [], reasons: [] }],
  })
  for (const field of ['状态', '改动', '验证', '关联', '遗留', '提交/发布']) assert.match(report, new RegExp(field))
  assert.match(report, /abc123/)
  assert.match(report, /退出码 0/)
  assert.match(report, /未验项与验证边界.*真实浏览器/)
  assert.ok(!report.includes('scripts/check.mjs'))
  assert.match(report, /完整命令、参数、脚本与输出保留/)
  assert.equal(proposalOf('【施工方案】\n做什么：写页面\n【回奏】\n- 状态：完成'), '做什么：写页面')
  assert.equal(proposalOf('没有方案'), undefined)
})
