import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, linkSync, rmSync, statSync, chmodSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { scopedFile, deletedFileHash } from '../src/scoped-files.ts'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'npc-scoped-file-')))
  const cwd = join(home, 'work')
  mkdirSync(cwd)
  return { home, cwd, close() { rmSync(home, { recursive: true, force: true }) } }
}
test('范围文件在独立沙箱读取、哈希 CAS 写入和模式恢复', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'src/file.txt', scope: ['src/'], signal: new AbortController().signal }
    assert.equal((await scopedFile({ ...input, action: 'read' })).content, null)
    await scopedFile({ ...input, action: 'write', content: '新正文', expectedHash: null })
    const previous = await scopedFile({ ...input, action: 'read' })
    assert.equal(previous.content, '新正文')
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '不应写入', expectedHash: hash('其他版本') }), /版本|hash|变化/)
    assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '新正文')
    await scopedFile({ ...input, action: 'restore', content: '原文', expectedHash: hash('新正文'), restoreMode: 0o755 })
    assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '原文')
    assert.equal(statSync(join(f.cwd, input.path)).mode & 0o777, 0o755)
    await scopedFile({ ...input, action: 'restore', content: '原文', expectedHash: hash('新正文'), restoreMode: 0o755 })
  } finally { f.close() }
})
test('祖先和末级软链接、硬链接、Git 目录不泄露或改写', async () => {
  const f = fixture()
  try {
    const outside = join(f.home, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), '不得泄露')
    symlinkSync(outside, join(f.cwd, 'linked-dir'))
    symlinkSync(join(outside, 'secret.txt'), join(f.cwd, 'linked.txt'))
    linkSync(join(outside, 'secret.txt'), join(f.cwd, 'hard.txt'))
    mkdirSync(join(f.cwd, '.git'))
    writeFileSync(join(f.cwd, '.git/config'), '元数据')
    for (const path of ['linked-dir/secret.txt', 'linked.txt', 'hard.txt', '.git/config', '../outside/secret.txt']) {
      const input = { cwd: f.cwd, path, scope: ['linked-dir/', 'linked.txt', 'hard.txt', '.git/', '../'], signal: new AbortController().signal }
      await assert.rejects(scopedFile({ ...input, action: 'read' }), /边界|范围|普通|链接|路径/)
      await assert.rejects(scopedFile({ ...input, action: 'write', content: '不应写入', expectedHash: hash('不得泄露') }), /边界|范围|普通|链接|路径/)
    }
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), '不得泄露')
    assert.equal(readFileSync(join(f.cwd, '.git/config'), 'utf8'), '元数据')
  } finally { f.close() }
})
test('补偿只删除匹配失败版本的新文件，外部修改拒绝且重复核对幂等', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'new.txt', scope: ['new.txt'], signal: new AbortController().signal }
    writeFileSync(join(f.cwd, 'new.txt'), '外部编辑')
    await assert.rejects(scopedFile({ ...input, action: 'restore', content: null, expectedHash: hash('失败成果') }), /版本|hash|变化/)
    assert.equal(readFileSync(join(f.cwd, 'new.txt'), 'utf8'), '外部编辑')
    writeFileSync(join(f.cwd, 'new.txt'), '失败成果')
    await scopedFile({ ...input, action: 'restore', content: null, expectedHash: hash('失败成果') })
    await scopedFile({ ...input, action: 'restore', content: null, expectedHash: hash('失败成果') })
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '取消后不得写', expectedHash: null, signal: AbortSignal.abort() }))
    assert.equal((await scopedFile({ ...input, action: 'read' })).content, null)
  } finally { f.close() }
})

test('真实沙箱拒绝非法 UTF-8，读取、写入及补偿均不损坏原始字节', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'invalid.txt', scope: ['invalid.txt'], signal: new AbortController().signal }
    for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0xf0, 0x9f])]) {
      writeFileSync(join(f.cwd, input.path), bytes)
      const expectedHash = createHash('sha256').update(bytes).digest('hex')
      for (const action of ['read', 'write', 'restore'] as const) {
        await assert.rejects(scopedFile({ ...input, action, content: '不应写入', expectedHash }), /UTF-8|普通|边界/)
        assert.deepEqual(readFileSync(join(f.cwd, input.path)), bytes)
      }
    }
    writeFileSync(join(f.cwd, input.path), '\uFEFF有效\uFFFD正文')
    assert.equal((await scopedFile({ ...input, action: 'read' })).content, '\uFEFF有效\uFFFD正文')
  } finally { f.close() }
})

test('真实沙箱及时拒绝 FIFO，不等待管道另一端', { timeout: 5000 }, async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'pipe', scope: ['pipe'], signal: new AbortController().signal }
    // 管道夹具在宿主创建；范围 worker 仍禁止 fork 和 network。
    execFileSync('/usr/bin/mkfifo', [join(f.cwd, input.path)])
    for (const action of ['read', 'write', 'restore'] as const) {
      await assert.rejects(scopedFile({ ...input, action, content: '不得写入', expectedHash: null }), /普通|边界/)
      assert.ok(statSync(join(f.cwd, input.path)).isFIFO())
    }
  } finally { f.close() }
})

test('真实沙箱 expectedMode CAS 拒绝仅模式变化，正文和新模式不被覆盖', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'mode.txt', scope: ['mode.txt'], signal: new AbortController().signal }
    writeFileSync(join(f.cwd, input.path), '同一正文', { mode: 0o600 })
    const previous = await scopedFile({ ...input, action: 'read' })
    chmodSync(join(f.cwd, input.path), 0o755)
    for (const action of ['write', 'restore'] as const) {
      await assert.rejects(scopedFile({ ...input, action, content: '修改正文', expectedHash: hash('同一正文'),
        expectedMode: previous.mode, restoreMode: 0o600 }), /版本|变化/)
      assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '同一正文')
      assert.equal(statSync(join(f.cwd, input.path)).mode & 0o777, 0o755)
    }
    await scopedFile({ ...input, action: 'write', content: '允许写入', expectedHash: hash('同一正文'), expectedMode: 0o755 })
    assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '允许写入')
  } finally { f.close() }
})

test('失败 CAS 和无效正文不创建缺失父目录或空文件', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'missing/deep/file.txt', scope: ['missing/'], signal: new AbortController().signal }
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '新正文', expectedHash: hash('已不存在') }))
    assert.equal(existsSync(join(f.cwd, 'missing')), false)
    await assert.rejects(scopedFile({ ...input, action: 'write', content: null, expectedHash: null }))
    assert.equal(existsSync(join(f.cwd, 'missing')), false)
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '\uD800', expectedHash: null }))
    assert.equal(existsSync(join(f.cwd, 'missing')), false)
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '含\0字节', expectedHash: null }))
    assert.equal(existsSync(join(f.cwd, 'missing')), false)
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '模式 CAS', expectedHash: null, expectedMode: 0o600 }))
    assert.equal(existsSync(join(f.cwd, 'missing')), false)
    await scopedFile({ ...input, action: 'write', content: '正常', expectedHash: null })
    assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '正常')
  } finally { f.close() }
})

test('有效请求创建父目录后失败不裸跑重试，不承诺空父目录回滚', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: `created/${'x'.repeat(256)}/file.txt`, scope: ['created/'], signal: new AbortController().signal }
    await assert.rejects(scopedFile({ ...input, action: 'write', content: '正常正文', expectedHash: null }), /ENAMETOOLONG/)
    // 创建目录不是文件写事务；不得用递归删除掩盖失败或删除并发他人的数据。
    assert.ok(statSync(join(f.cwd, 'created')).isDirectory())
    assert.equal((await scopedFile({ cwd: f.cwd, path: 'created/file.txt', scope: ['created/'],
      action: 'read', signal: input.signal })).content, null)
  } finally { f.close() }
})

test('路径 aliases 不扩大范围，祖先软链接和 Git 大小写别名拒绝', async () => {
  const f = fixture()
  try {
    mkdirSync(join(f.cwd, 'src'))
    writeFileSync(join(f.cwd, 'src/file.txt'), '原文')
    const input = { cwd: f.cwd, scope: ['src/'], signal: new AbortController().signal }
    assert.equal((await scopedFile({ ...input, path: './src//file.txt', action: 'read' })).content, '原文')
    mkdirSync(join(f.cwd, '.git'))
    writeFileSync(join(f.cwd, '.git/config'), '元数据')
    for (const path of ['src/../.git/config', '.GIT/config']) {
      await assert.rejects(scopedFile({ ...input, scope: ['.GIT/', 'src/'], path, action: 'read' }), /边界|范围|路径/)
    }
    symlinkSync(join(f.cwd, 'src'), join(f.cwd, 'alias'))
    await assert.rejects(scopedFile({ ...input, scope: ['alias/'], path: 'alias/file.txt', action: 'read' }), /边界|链接/)
    assert.equal(readFileSync(join(f.cwd, 'src/file.txt'), 'utf8'), '原文')
  } finally { f.close() }
})

test('受控删除要求存在的正文及模式 CAS，删除状态可用于精确恢复', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, path: 'delete.txt', scope: ['delete.txt'], signal: new AbortController().signal }
    writeFileSync(join(f.cwd, input.path), '可恢复原文', { mode: 0o755 })
    for (const cas of [
      { expectedHash: hash('其它正文'), expectedMode: 0o755 },
      { expectedHash: hash('可恢复原文'), expectedMode: 0o600 },
      { expectedHash: hash('可恢复原文') },
      { expectedHash: null, expectedMode: 0o755 },
    ]) {
      await assert.rejects(scopedFile({ ...input, action: 'delete', ...cas }))
      assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '可恢复原文')
    }
    assert.equal((await scopedFile({ ...input, action: 'delete', expectedHash: hash('可恢复原文'), expectedMode: 0o755 })).content, null)
    assert.equal(existsSync(join(f.cwd, input.path)), false)
    await assert.rejects(scopedFile({ ...input, action: 'delete', expectedHash: hash('可恢复原文'), expectedMode: 0o755 }))
    assert.equal(deletedFileHash, 'npc:deleted:v1')
    await scopedFile({ ...input, action: 'restore', content: '可恢复原文', expectedHash: deletedFileHash, restoreMode: 0o755 })
    assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '可恢复原文')
    assert.equal(statSync(join(f.cwd, input.path)).mode & 0o777, 0o755)
    writeFileSync(join(f.cwd, input.path), '外部新文')
    await assert.rejects(scopedFile({ ...input, action: 'restore', content: '可恢复原文',
      expectedHash: deletedFileHash, restoreMode: 0o755 }))
    assert.equal(readFileSync(join(f.cwd, input.path), 'utf8'), '外部新文')
  } finally { f.close() }
})

test('删除不创建缺失父目录，并拒绝目录、链接、二进制及 Git 元数据', async () => {
  const f = fixture()
  try {
    const input = { cwd: f.cwd, scope: ['src/', 'missing/', '.git/'], signal: new AbortController().signal }
    await assert.rejects(scopedFile({ ...input, path: 'missing/deep/file.txt', action: 'delete',
      expectedHash: hash('不存在'), expectedMode: 0o600 }))
    assert.equal(existsSync(join(f.cwd, 'missing')), false)
    mkdirSync(join(f.cwd, 'src'))
    writeFileSync(join(f.home, 'outside.txt'), '外部')
    symlinkSync(join(f.home, 'outside.txt'), join(f.cwd, 'src/link'))
    linkSync(join(f.home, 'outside.txt'), join(f.cwd, 'src/hard'))
    writeFileSync(join(f.cwd, 'src/binary'), Buffer.from([0xff, 0]))
    mkdirSync(join(f.cwd, '.git'))
    writeFileSync(join(f.cwd, '.git/config'), '外部')
    for (const path of ['src', 'src/link', 'src/hard', 'src/binary', '.git/config']) {
      await assert.rejects(scopedFile({ ...input, path, action: 'delete', expectedHash: hash('外部'), expectedMode: 0o600 }))
      assert.equal(existsSync(join(f.cwd, path)), true)
    }
    assert.equal(readFileSync(join(f.home, 'outside.txt'), 'utf8'), '外部')
  } finally { f.close() }
})
