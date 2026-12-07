import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { projectTask } from '../src/view.ts'
import { BoardStore } from '../src/board.ts'
import type { Task } from '../src/domain.ts'

function fixture(run: (store: Store, board: BoardStore) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'onenpc-board-'))
  const store = new Store(dir)
  const board = new BoardStore(store.directory)
  try { run(store, board) }
  finally { board.close(); store.close(); rmSync(dir, { recursive: true, force: true }) }
}

function seed(store: Store, count = 125): Task[] {
  return Array.from({ length: count }, (_, i) =>
    store.intake({ source: `owned:${i}`, text: `旨意 ${i}`, sessionId: 'owner' }))
}

test('真实 SQLite 摘要默认 50 条，稳定翻完 125 条，不因更新重排或混入新任务', () => {
  fixture((store, board) => {
    const tasks = seed(store)
    store.intake({ source: 'foreign', text: '其他会话', sessionId: 'foreign' })
    const first = board.list('owner')
    assert.equal(first.items.length, 50)
    assert.equal(first.hasMore, true)
    assert.ok(first.nextCursor)
    assert.deepEqual(first.items.map(t => t.id), tasks.slice(-50).reverse().map(t => t.id))
    store.save({ ...tasks[0]!, status: 'running' }, 'started')
    const added = store.intake({ source: 'new', text: '新任务', sessionId: 'owner' })
    const second = board.list('owner', { cursor: first.nextCursor! })
    const third = board.list('owner', { cursor: second.nextCursor! })
    assert.equal(second.items.length, 50)
    assert.equal(third.items.length, 25)
    assert.equal(third.hasMore, false)
    assert.equal(third.nextCursor, null)
    const ids = [...first.items, ...second.items, ...third.items].map(t => t.id)
    assert.deepEqual(ids, tasks.toReversed().map(t => t.id))
    assert.equal(new Set(ids).size, 125)
    assert.equal(ids.includes(added.id), false)
    assert.equal(board.list('owner').items[0]!.id, added.id)
    assert.equal(first.eventCursor, third.eventCursor)
  })
})

test('单任务预算扩容在摘要和正文一致，不回填宿主默认额度', () => {
  fixture((store, board) => {
    const task = seed(store, 1)[0]!
    store.save({ ...task, limits: { maxCalls: 40, maxSteps: 120 }, calls: 20 }, 'budget-expanded')
    assert.equal(board.list('owner').items[0]!.budget.maxCalls, 40)
    assert.equal(board.list('owner').items[0]!.budget.maxSteps, 120)
    assert.equal(board.detail('owner', task.id).budget.maxCalls, 40)
    assert.equal(board.detail('owner', task.id).budget.calls, 20)
  })
})

test('命令与模型分开：摘要和详情展示模型额度，总台账保持全部调用', () => {
  fixture((store, board) => {
    const task = seed(store, 1)[0]!
    const current = store.save({ ...task, calls: 22, commandCalls: 13, steps: 13 }, 'metered')
    assert.equal(board.list('owner').items[0]!.budget.calls, 9)
    assert.equal(board.detail('owner', task.id).budget.calls, 9)
    assert.equal(board.detail('owner', task.id).budget.totalCalls, 22)
    assert.equal(store.usage(task.id).calls, 22)
    assert.equal(store.usage(task.id).commandCalls, 13)
    assert.throws(() => store.save({ ...current, commandCalls: 14 }, 'reclassify'), /重分类/)
    assert.throws(() => store.save({ ...current, calls: 9, commandCalls: 0 }, 'reset'), /清零/)
  })
})

test('成效查询读取完整来源批次，不依赖摘要分页，不泄漏其他会话', () => {
  fixture((store, board) => {
    seed(store, 125)
    store.intake({ source: 'foreign-metrics', text: '其他会话秘密', sessionId: 'foreign' })
    const metrics = board.metrics('owner')
    assert.equal(metrics.counts.received, 125)
    assert.equal(metrics.counts.unverified, 125)
    assert.equal(metrics.rates.automaticDelivery.value, null)
    assert.equal(JSON.stringify(metrics).includes('其他会话秘密'), false)
    assert.equal(board.metrics('foreign').counts.received, 1)
    assert.throws(() => board.metrics(''), /会话/)
    assert.equal(board.metrics('owner', { to: '2000-01-01T00:00:00Z' }).counts.received, 0)
  })
})

test('摘要兼容 projectTask 轻字段，但不传旨意全文、成果、回奏、重报告或 raw', () => {
  fixture((store, board) => {
    const text = '首'.repeat(40) + '😀'.repeat(20) + '秘密全文'.repeat(1000)
    let task = store.intake({ source: 'mention:rich', text, sessionId: 'owner', cwd: '/tmp/source', preferredRole: '工部尚书' })
    const heavy = '秘密正文'.repeat(20_000)
    task = store.save({ ...task, status: 'cancelled', grade: 'M', calls: 3, steps: 5, rejections: 2,
      plan: { kind: 'change', scope: ['src/file.ts'], factors: {}, criteria: [{ id: 'C1', text: heavy }], checks: [] },
      artifacts: [{ id: 'A1', hash: 'hash', attemptId: 'run', files: [{ path: 'file', content: heavy }], diff: heavy }],
      attempts: [{ id: 'run', role: 'work', round: 1, input: heavy, output: heavy, startAt: task.createdAt }],
      delivery: { version: 'A1', report: heavy, at: task.createdAt },
    }, 'delivered', heavy)
    const summary = board.list('owner').items[0]!
    const full = projectTask(task, store.events(task.id))
    for (const key of ['id', 'title', 'status', 'tier', 'role', 'origin', 'cwd', 'sourceCwd',
      'createdAt', 'updatedAt', 'at', 'updated', 'deliveryVersion', 'archived', 'rejected', 'budget'] as const) {
      assert.deepEqual(summary[key], full[key], key)
    }
    assert.equal(summary.revision, task.revision)
    assert.equal(summary.sessionId, 'owner')
    for (const key of ['requirement', 'rounds', 'raw', 'delivery', 'artifacts', 'audit', 'acceptance', 'workspace']) {
      assert.equal(key in summary, false, key)
    }
    assert.ok(JSON.stringify(summary).length < 2000)
    const detail = board.detail('owner', task.id)
    assert.equal(detail.raw.task.text, text)
    assert.equal(detail.delivery, heavy)
    assert.equal(detail.rounds[0].nodes.find((n: { kind: string }) => n.kind === '施工').artifacts[0].content, heavy)
  })
})

test('事件轮询按 seq/revision 捕获旧任务连续更新，分页期间新增更新不漏报', () => {
  fixture((store, board) => {
    const tasks = seed(store)
    let foreign = store.intake({ source: 'foreign', text: '不公开', sessionId: 'foreign' })
    const snapshot = board.list('owner')
    let task = tasks[0]!
    for (let i = 0; i < 110; i++) task = store.save({ ...task, steps: i }, 'step', '重报告'.repeat(2000))
    foreign = store.save(foreign, 'step', '其他会话秘密')
    const first = board.changes('owner', { cursor: snapshot.eventCursor })
    assert.equal(first.items.length, 100)
    assert.equal(first.hasMore, true)
    assert.ok(first.nextCursor)
    assert.equal(first.items[0]!.revision, 1)
    assert.equal(first.items.at(-1)!.revision, 100)
    assert.ok(first.items.every(e => e.taskId === task.id && !('detail' in e) && !('body' in e)))
    task = store.save(task, 'step', '分页过程中新更新')
    const second = board.changes('owner', { cursor: first.cursor })
    assert.deepEqual(second.items.map(e => e.revision), Array.from({ length: 10 }, (_, i) => i + 101))
    assert.equal(second.hasMore, false)
    assert.equal(second.nextCursor, null)
    const third = board.changes('owner', { cursor: second.cursor })
    assert.deepEqual(third.items.map(e => e.revision), [111])
    const empty = board.changes('owner', { cursor: third.cursor })
    assert.deepEqual(empty.items, [])
    assert.equal(board.list('owner', { limit: 100 }).items.some(t => t.id === task.id), false)
    assert.equal(board.detail('owner', task.id).revision, 111)
    assert.equal(foreign.revision, 1)
  })
})

test('摘要快照高水位之后的创建、归档和撤旨均有事件，不依赖时间戳排序', () => {
  fixture((store, board) => {
    const checkpoint = board.list('owner').eventCursor
    let task = store.intake({ source: 'a', text: '新增', sessionId: 'owner' })
    task = store.save({ ...task, archived: true }, 'archive')
    task = store.save({ ...task, status: 'cancelled' }, 'cancel-requested')
    const page = board.changes('owner', { cursor: checkpoint })
    assert.deepEqual(page.items.map(e => e.kind), ['received', 'archive', 'cancel-requested'])
    assert.deepEqual(page.items.map(e => e.revision), [0, 1, 2])
    assert.ok(page.items.every((e, i, a) => i === 0 || e.seq > a[i - 1]!.seq))
    assert.equal(board.list('owner').items[0]!.status, 'canceled')
    assert.equal(board.list('owner').items[0]!.archived, true)
  })
})

test('精确详情和审计同归属，未知 id 与跨会话 id 都拒读，不能前缀或 SQL 注入', () => {
  fixture((store, board) => {
    const task = seed(store, 1)[0]!
    for (const id of [task.id, task.id.slice(0, 8), "' OR 1=1 --", 'missing']) {
      assert.throws(() => board.detail('foreign', id), /不存在或不归当前会话/)
      assert.throws(() => board.audit('foreign', id), /不存在或不归当前会话/)
    }
    assert.throws(() => board.detail('owner', task.id.slice(0, 8)), /不存在或不归当前会话/)
    assert.deepEqual(board.list("' OR 1=1 --").items, [])
    assert.equal(board.detail('owner', task.id).id, task.id)
  })
})

test('审计默认最多 100 条，独立降序稳定分页，详情只带第一页审计', () => {
  fixture((store, board) => {
    let task = seed(store, 1)[0]!
    for (let i = 0; i < 124; i++) task = store.save(task, 'step', `审计正文 ${i}`)
    const first = board.audit('owner', task.id)
    assert.equal(first.items.length, 100)
    assert.equal(first.hasMore, true)
    assert.equal(first.items[0]!.revision, 124)
    task = store.save(task, 'step', '后插入')
    const second = board.audit('owner', task.id, { cursor: first.nextCursor! })
    assert.equal(second.items.length, 25)
    assert.equal(second.hasMore, false)
    assert.deepEqual([...first.items, ...second.items].map(e => e.revision),
      Array.from({ length: 125 }, (_, i) => 124 - i))
    const detail = board.detail('owner', task.id)
    assert.equal(detail.audit.length, 100)
    assert.equal(detail.raw.events.length, 100)
    assert.equal(detail.auditPage.hasMore, true)
    assert.ok(detail.auditPage.nextCursor)
    assert.equal(detail.updatedAt, store.events(task.id).at(-1)!.at)
  })
})

test('游标有签名且绑定会话、查询种类和审计任务，拒绝篡改和无效编码', () => {
  fixture((store, board) => {
    const tasks = seed(store)
    const list = board.list('owner')
    assert.throws(() => board.list('foreign', { cursor: list.nextCursor! }), /游标无效/)
    assert.throws(() => board.changes('foreign', { cursor: list.eventCursor }), /游标无效/)
    assert.throws(() => board.changes('owner', { cursor: list.nextCursor! }), /游标无效/)
    const [payload, signature] = list.nextCursor!.split('.')
    const changed = JSON.parse(Buffer.from(payload!, 'base64url').toString())
    changed.sessionId = 'foreign'
    const tampered = `${Buffer.from(JSON.stringify(changed)).toString('base64url')}.${signature}`
    assert.throws(() => board.list('foreign', { cursor: tampered }), /游标无效/)
    for (const cursor of ['', 'broken', 'a.b.c', 'a.b', `${payload}.AAAA`, 'x'.repeat(9000)]) {
      assert.throws(() => board.list('owner', { cursor }), /游标无效/)
      assert.throws(() => board.changes('owner', { cursor }), /游标无效/)
    }
    let task = tasks[0]!
    for (let i = 0; i < 101; i++) task = store.save(task, 'step')
    const audit = board.audit('owner', task.id)
    assert.throws(() => board.audit('owner', tasks[1]!.id, { cursor: audit.nextCursor! }), /游标无效/)
    assert.throws(() => board.list('owner', { cursor: audit.nextCursor! }), /游标无效/)
  })
})

test('页大小有严格边界，空会话拒绝；任务可选 100 条，审计与事件上限 100', () => {
  fixture((store, board) => {
    const task = seed(store)[0]!
    assert.equal(board.list('owner', { limit: 100 }).items.length, 100)
    for (const limit of [0, -1, 101, 1.5, NaN, Infinity, '50' as unknown as number]) {
      assert.throws(() => board.list('owner', { limit }), /页大小/)
      assert.throws(() => board.changes('owner', { limit }), /页大小/)
      assert.throws(() => board.audit('owner', task.id, { limit }), /页大小/)
    }
    for (const sessionId of ['', '   ']) {
      assert.throws(() => board.list(sessionId), /会话/)
      assert.throws(() => board.changes(sessionId), /会话/)
      assert.throws(() => board.detail(sessionId, task.id), /会话/)
      assert.throws(() => board.audit(sessionId, task.id), /会话/)
    }
  })
})

test('复用 DatabaseSync 时仅 SQL LIMIT 投影摘要，关闭模块不关闭调用方连接', () => {
  fixture((store) => {
    seed(store)
    const db = new DatabaseSync(join(store.directory, 'state.sqlite'), { readOnly: true })
    const queries: string[] = []
    const prepare = db.prepare.bind(db)
    db.prepare = sql => { queries.push(sql); return prepare(sql) }
    const board = new BoardStore(db)
    try {
      const page = board.list('owner', { limit: 10 })
      board.changes('owner')
      assert.equal(page.items.length, 10)
      assert.ok(queries.some(sql => /json_extract\(t\.body, '\$\.sessionId'\)/.test(sql)))
      assert.ok(queries.some(sql => /substr\(json_extract\(t\.body, '\$\.text'\)/.test(sql)))
      assert.ok(queries.filter(sql => /ORDER BY/.test(sql)).every(sql => /LIMIT/.test(sql)))
      assert.equal(queries.some(sql => /SELECT\s+(?:t\.)?body\b/i.test(sql)), false)
      assert.equal(queries.some(sql => /SELECT\s+\*/i.test(sql)), false)
      board.close()
      board.close()
      assert.equal(db.isOpen, true)
      assert.throws(() => board.list('owner'), /已关闭/)
    } finally { board.close(); db.close() }
  })
})

test('目录连接只读且不接管 Store 所有权，不存在的数据库不会被创建', () => {
  fixture((store, board) => {
    const task = seed(store, 1)[0]!
    assert.equal(board.detail('owner', task.id).id, task.id)
    assert.throws(() => new Store(store.directory), /另一宿主/)
    const missing = join(store.directory, 'missing')
    assert.throws(() => new BoardStore(missing))
    assert.equal(existsSync(missing), false)
    board.close()
    store.save(task, 'step')
  })
})

test('任务高水位读后另一连接保存更新，摘要与事件检查点仍属于同一 SQLite 快照', () => {
  fixture((store) => {
    const task = seed(store, 1)[0]!
    const db = new DatabaseSync(join(store.directory, 'state.sqlite'), { readOnly: true })
    const prepare = db.prepare.bind(db)
    let injected = false
    db.prepare = sql => {
      const statement = prepare(sql)
      if (sql === 'SELECT coalesce(max(rowid), 0) AS value FROM tasks') {
        const get = statement.get.bind(statement)
        statement.get = () => {
          const result = get()
          if (!injected) {
            injected = true
            store.save({ ...task, status: 'running' }, 'started')
          }
          return result
        }
      }
      return statement
    }
    const board = new BoardStore(db)
    try {
      const page = board.list('owner')
      assert.equal(injected, true)
      assert.equal(page.items[0]!.revision, 0)
      assert.equal(page.items[0]!.status, 'queued')
      const updates = board.changes('owner', { cursor: page.eventCursor })
      assert.deepEqual(updates.items.map(e => [e.taskId, e.revision]), [[task.id, 1]])
      assert.equal(board.list('owner').items[0]!.revision, 1)
      db.exec('BEGIN')
      board.list('owner')
      board.changes('owner')
      board.detail('owner', task.id)
      assert.throws(() => board.detail('foreign', task.id), /不归当前会话/)
      assert.equal(db.isTransaction, true)
      db.exec('ROLLBACK')
      assert.equal(db.isTransaction, false)
    } finally { board.close(); db.close() }
  })
})

test('默认游标不跨实例复用；稳定宿主密钥可复用，过短密钥拒绝', () => {
  fixture((store, board) => {
    seed(store)
    const other = new BoardStore(store.directory)
    const secret = 's'.repeat(32)
    const first = new BoardStore(store.directory, { cursorSecret: secret, limits: { maxCalls: 8, maxSteps: 20 } })
    const second = new BoardStore(store.directory, { cursorSecret: Buffer.from(secret) })
    try {
      assert.throws(() => other.list('owner', { cursor: board.list('owner').nextCursor! }), /游标无效/)
      const page = first.list('owner')
      assert.equal(page.items[0]!.budget.maxCalls, 8)
      assert.equal(page.items[0]!.budget.maxSteps, 20)
      assert.equal(first.detail('owner', page.items[0]!.id).budget.maxCalls, 8)
      const next = second.list('owner', { cursor: page.nextCursor! })
      assert.equal(next.items.length, 50)
      assert.equal(next.items.some(t => page.items.some(p => p.id === t.id)), false)
      assert.throws(() => new BoardStore(store.directory, { cursorSecret: 'short' }), /至少需要 32 字节/)
    } finally { first.close(); second.close(); other.close() }
  })
})
