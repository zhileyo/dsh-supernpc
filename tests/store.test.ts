import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store.ts'
import { DatabaseSync } from 'node:sqlite'
import { collectMorning, morningView } from '../src/morning.ts'

test('下旨自定义品级持久保存且受理后不可修改，默认与旧台账保持自动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-intake-grade-'))
  let store = new Store(dir)
  try {
    const input = { source: 'custom', sessionId: 's', text: '修改文件', requestedGrade: 'M' as const }
    const task = store.intake(input)
    assert.equal(task.requestedGrade, 'M')
    assert.equal(store.intake({ ...input, requestedGrade: 'XL' }).requestedGrade, 'M')
    for (const requestedGrade of ['S0', 'XL', undefined] as const) {
      assert.throws(() => store.save({ ...task, requestedGrade }, 'grade-edit'), /下旨|品级/)
    }
    assert.throws(() => store.intake({ ...input, source: 'bad', requestedGrade: 'bad' as any }), /品级/)
    const automatic = store.intake({ source: 'auto', sessionId: 's', text: '自动判级' })
    assert.equal(automatic.requestedGrade, undefined)
    assert.throws(() => store.save({ ...automatic, requestedGrade: 'M' }, 'grade-edit'), /下旨|品级/)
    store.close()
    store = new Store(dir)
    assert.equal(store.get(task.id).requestedGrade, 'M')
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('旧 v3 台账缺少方案和负证据数组时，读取与重复受理返回一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-store-legacy-'))
  let store = new Store(dir)
  try {
    const input = { source: 'legacy', text: '旧旨意', sessionId: 's' }
    const task = store.intake(input)
    store.close()
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    try {
      const legacy = { ...task } as Partial<typeof task>
      delete legacy.proposals
      delete legacy.negative
      db.prepare('UPDATE tasks SET body=? WHERE id=?').run(JSON.stringify(legacy), task.id)
    } finally { db.close() }
    store = new Store(dir)
    const read = store.get(task.id)
    assert.deepEqual(read.proposals, [])
    assert.deepEqual(read.negative, [])
    assert.deepEqual(store.intake(input), read)
    assert.equal(store.events(task.id).length, 1)
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('朝议旧快照不能覆盖并发保存的新场次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npc-court-store-'))
  const store = new Store(dir)
  try {
    const first = store.courtRead()
    const stale = store.courtRead()
    first.seq = 1
    store.courtWrite(first)
    stale.seq = 2
    assert.throws(() => store.courtWrite(stale), /版本冲突/)
    assert.equal(store.courtRead().seq, 1)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('来源去重跨重启有效，不误合并不同消息', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-store-'))
  let store = new Store(dir)
  try {
    const a = store.intake({ source: 's:m1', text: '同一要求', sessionId: 's' })
    assert.equal(store.intake({ source: 's:m1', text: '同一要求', sessionId: 's' }).id, a.id)
    assert.notEqual(store.intake({ source: 's:m2', text: '同一要求', sessionId: 's' }).id, a.id)
    store.close()
    store = new Store(dir)
    assert.equal(store.intake({ source: 's:m1', text: '同一要求', sessionId: 's' }).id, a.id)
    assert.equal(store.events(a.id).filter(e => e.kind === 'received').length, 1)
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('乐观版本检查拒绝旧快照覆盖新记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-store-'))
  const store = new Store(dir)
  try {
    const a = store.intake({ source: 'm1', text: '测试', sessionId: 's' })
    const stale = structuredClone(a)
    store.save({ ...a, status: 'stopped', stopReason: '缺模型' }, 'stopped')
    assert.throws(() => store.save(stale, 'overwrite'), /版本冲突/)
    assert.equal(store.get(a.id).stopReason, '缺模型')
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})

test('损坏数据库拒绝启动，不初始化空台账', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-store-'))
  try {
    writeFileSync(join(dir, 'state.sqlite'), '损坏数据')
    assert.throws(() => new Store(dir))
  } finally { rmSync(dir, { recursive: true }) }
})

test('同一台账禁止第二个宿主并行启动，关闭后可重新接管', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-owner-'))
  const store = new Store(dir)
  try {
    assert.throws(() => new Store(dir), /另一宿主/)
    store.close()
    const next = new Store(dir)
    next.close()
  } finally { rmSync(dir, { recursive: true }) }
})

test('朝报全源失败保留上次成功正文，并单独展示本次失败健康', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-morning-lastgood-'))
  const store = new Store(dir)
  const sources = [{ name: '甲', cat: 'ai', url: 'https://example.com/rss' }]
  try {
    store.morningWrite(await collectMorning({ sources, now: 1_000_000,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<rss><item><title>旧报</title></item></rss>' }),
    }))
    store.morningWrite(await collectMorning({ sources, now: 10_000_000,
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }),
    }))
    const view = morningView(store.morningRead(), 10_000_000)
    assert.equal(view.status, 'failed')
    assert.equal(view.items[0]!.title, '旧报')
    assert.equal(view.stale, true)
    assert.equal(view.sources[0]!.ok, false)
    assert.equal(view.generatedAt, new Date(1_000_000).toISOString())
  } finally { store.close(); rmSync(dir, { recursive: true }) }
})
