import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pipeline } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { fixtureContract } from './fixture-contract.ts'

for (const changedDependency of [false, true]) {
  test(`移除施工系统验证后：依赖${changedDependency ? '变化' : '不变'}，刑部每版独立执行且不跨版复用`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'npc-pipeline-reuse-')), cwd = join(directory, 'source')
    execFileSync('git', ['init', '-q', cwd])
    writeFileSync(join(cwd, 'input.txt'), 'base')
    writeFileSync(join(cwd, 'other.txt'), 'old')
    execFileSync('git', ['add', '.'], { cwd })
    execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'fixture'], { cwd })
    const store = new Store(join(directory, 'ledger'))
    const check = { id: 'unit', command: process.execPath,
      args: ['-e', "console.log(require('node:fs').readFileSync('input.txt','utf8'))"] }
    const task = store.intake({ source: 'reuse', sessionId: 's', text: '修改正文并独立核验', cwd })
    let works = 0, reviews = 0
    try {
      const pipeline = new Pipeline(store, { async run(input) {
        if (input.role === 'plan') return { childId: input.attemptId, output: '立项', structured: fixtureContract(input, {
          kind: 'change', factors: { files: 2, domains: 1, risk: 'none', parallel: false },
          scope: ['input.txt', 'other.txt'], criteria: [{ id: 'ac', text: '正文齐备' }], checks: [check],
        }) }
        if (input.role === 'work') {
          works += 1
          writeFileSync(join(input.cwd!, 'other.txt'), `round ${works}`)
          if (changedDependency && works === 2) writeFileSync(join(input.cwd!, 'input.txt'), 'new')
          return { childId: input.attemptId, output: '【施工方案】完善正文\n【回奏】本轮完成' }
        }
        const passed = ++reviews > 1
        return { childId: input.attemptId, output: passed ? '独立通过' : '封驳',
          structured: { version: input.version, verdict: passed ? 'pass' : 'reject',
            body: passed ? '齐备' : '需完善正文', intent: 'change', coversOriginal: true,
            reasons: passed ? [] : ['正文不齐备'], items: [{ id: 'ac', passed,
              evidence: [`artifact:${input.version}`, 'check:unit'] }] } }
      } }, { allowedChecks: [{ ...check, dependencies: {
        version: 1, trust: 'host-trusted', inputs: ['input.txt'], environmentHash: 'a'.repeat(64),
      } }] })
      await pipeline.run(task.id)
      const result = store.get(task.id)
      assert.equal(result.status, 'delivered', result.stopReason)
      assert.equal(result.rejections, 1)
      assert.equal(works, 2)
      const [first, final] = result.artifacts
      assert.ok(first && final)
      const actual = result.checks.filter(c => c.purpose !== 'review' && !c.reusedFrom)
      const reused = result.checks.filter(c => c.reusedFrom)
      assert.equal(actual.length, 0)
      assert.equal(reused.length, 0)
      const independent = result.checks.filter(c => c.purpose === 'review')
      assert.deepEqual(independent.map(c => c.version), [first.id, final.id])
      assert.ok(independent.every(c => !c.reusedFrom && c.isolation))
      assert.equal(independent[1]!.output.trim(), changedDependency ? 'new' : 'base')
      assert.equal(readFileSync(join(cwd, 'other.txt'), 'utf8'), 'old')
      assert.equal(result.activeValidation, undefined)
    } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
  })
}
