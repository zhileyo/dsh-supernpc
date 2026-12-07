import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { Store } from '../src/store.ts'
import { capture, assertWriteAttribution } from '../src/evidence.ts'

test('真实 Git 原文与写入哈希链一致可归因，外部先改和未确认落盘拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-attribution-'))
  const rawCwd = join(dir, 'repo')
  execFileSync('git', ['init', '--quiet', rawCwd])
  const cwd = realpathSync(rawCwd)
  const store = new Store(join(dir, 'data'))
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  try {
    writeFileSync(join(cwd, 'a.txt'), '原文')
    execFileSync('git', ['add', 'a.txt'], { cwd })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture'], { cwd })
    const before = await capture(cwd, undefined, 'before')
    const task = store.intake({ source: 'attribution', text: '修改', sessionId: 's', cwd })
    writeFileSync(join(cwd, 'a.txt'), '成果')
    const after = await capture(cwd, undefined, 'work')
    const records = [{ id: 'write', attemptId: 'work', path: 'a.txt', at: new Date().toISOString(),
      beforeHash: hash('原文'), afterHash: hash('成果'), state: 'written' as const }]
    await assertWriteAttribution(cwd, before, after, { ...task, writes: records })
    await assert.rejects(assertWriteAttribution(cwd, before, after, { ...task, writes: [{ ...records[0]!, beforeHash: hash('外部篡改') }] }), /归因链/)
    await assert.rejects(assertWriteAttribution(cwd, before, after, { ...task, writes: [{ ...records[0]!, state: 'unknown' }] }), /归因链/)
    await assert.rejects(assertWriteAttribution(cwd, before, after, task), /无法归因/)
    writeFileSync(join(cwd, 'a.txt'), '原文')
    const restored = await capture(cwd, undefined, 'restore')
    await assertWriteAttribution(cwd, after, restored, { ...task, writes: [{
      ...records[0]!, attemptId: 'restore', beforeHash: hash('成果'), afterHash: hash('原文'),
    }] })
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('成果取证拒绝不可无损 UTF-8，普通正文通过描述符读取', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'npc-capture-')))
  try {
    execFileSync('git', ['init', '--quiet', '--template=', dir])
    writeFileSync(join(dir, 'a.txt'), Buffer.from([0xc3, 0x28]))
    await assert.rejects(capture(dir, undefined, 'invalid'), /UTF-8/)
    writeFileSync(join(dir, 'a.txt'), '有效中文\n')
    const artifact = await capture(dir, undefined, 'valid')
    assert.equal(artifact.files[0]?.content, '有效中文\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
