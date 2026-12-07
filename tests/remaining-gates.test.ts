import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { Pipeline } from '../src/pipeline.ts'
import { fixtureContract } from './fixture-contract.ts'

for (const scenario of ['production-action', 'negative-audit'] as const) {
  test(`正式交旨门拒绝 ${scenario}`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'onenpc-remaining-gates-')), cwd = join(directory, 'source')
    execFileSync('git', ['init', '-q', cwd])
    const store = new Store(join(directory, 'ledger'))
    const check = { id: 'check', command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('a.txt','utf8'),'ok')"] }
    const task = store.intake({ source: '1', sessionId: 'source', text: '修改文件', cwd })
    try {
      const pipeline = new Pipeline(store, { async run(input) {
        if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
          kind: 'change', factors: { files: scenario === 'negative-audit' ? 11 : 1, domains: 1,
            risk: scenario === 'production-action' ? 'production' : 'none', parallel: false },
          scope: scenario === 'production-action' ? ['scripts/'] : ['a.txt'],
          criteria: [{ id: 'ac', text: '文件正文有据' }], checks: [check],
          observations: scenario === 'negative-audit' ? [{ id: 'o', text: '独立核对正文' }] : [],
          proposal: { changes: '修改范围内文件', verification: '实际核对正文', done: '全部验收通过' },
          workItems: [{ id: 'w', role: '工部尚书', scope: scenario === 'production-action' ? ['scripts/'] : ['a.txt'],
            criteria: ['ac'], dependsOn: [], goal: '修改文件' }],
        }) }
        if (input.role === 'work') {
          if (scenario === 'production-action') {
            mkdirSync(join(input.cwd!, 'scripts'))
            writeFileSync(join(input.cwd!, 'scripts/deploy.ts'), '生产部署脚本')
          } else writeFileSync(join(input.cwd!, 'a.txt'), 'ok')
          return { childId: input.attemptId, output: '【施工方案】范围施工\n【回奏】完成' }
        }
        return { childId: input.attemptId, output: '独立审核', structured: { version: input.version,
          verdict: 'pass', body: '核对', intent: 'change', coversOriginal: true, reasons: [],
          items: [{ id: 'ac', passed: true, evidence: [`artifact:${input.version}`,
            ...(input.version?.startsWith('plan-') ? [] : ['check:check', 'observation:o'])] }],
          observations: input.version?.startsWith('plan-') ? [] : [{ id: 'o', passed: input.role !== 'audit', output: '御史发现原旨尚未满足' }] } }
      } }, { allowedChecks: [check] })
      await pipeline.run(task.id)
      const stopped = store.get(task.id)
      assert.equal(stopped.status, 'stopped')
      assert.equal(stopped.delivery, undefined)
      if (scenario === 'production-action') {
        assert.equal(stopped.stop?.category, 'authorization')
        assert.equal(stopped.reviews.length, 0)
      } else assert.match(stopped.stopReason!, /观察.*矛盾/)
    } finally { store.close(); rmSync(directory, { recursive: true }) }
  })
}
