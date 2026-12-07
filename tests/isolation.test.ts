import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { Store } from '../src/store.ts'
import { Pipeline, type RunInput } from '../src/pipeline.ts'
import { verify, capture } from '../src/evidence.ts'
import { createTaskWorkspace, assertTaskWorkspace, gitBase } from '../src/workspace.ts'
import { runIsolated } from '../src/isolation.ts'
import { fixtureContract } from './fixture-contract.ts'

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'npc-isolation-')))
  const cwd = join(dir, '中文 空格仓库')
  mkdirSync(cwd)
  execFileSync('git', ['init', '--quiet', cwd])
  writeFileSync(join(cwd, 'result.txt'), '原文')
  execFileSync('git', ['add', 'result.txt'], { cwd })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'fixture'], { cwd })
  const store = new Store(join(dir, 'data'))
  return { dir, cwd, store, cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}
function approved(input: RunInput) {
  return { childId: input.attemptId, output: '独立核验', structured: {
    version: input.version, verdict: 'pass', intent: 'change', coversOriginal: true, criteriaVersion: 1, body: '实际文件满足要求',
    items: [{ id: 'ac1', passed: true, evidence: [`artifact:${input.version}`, 'check:c1',
      ...(input.prompt.includes('"id":"c2"') ? ['check:c2'] : [])] }], reasons: [],
  } }
}

test('任务施工使用独立 Git 副本，交旨保留副本位置且不修改来源仓库', async () => {
  const f = fixture()
  const args = ['-e', "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'成果')"]
  const calls: RunInput[] = []
  let execution = ''
  const pipeline = new Pipeline(f.store, { async run(input) {
    calls.push(input)
    if (input.role === 'plan') return { childId: input.attemptId, output: '立项', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['result.txt'],
      criteria: [{ id: 'ac1', text: '正文为成果' }], checks: [{ id: 'c1', command: process.execPath, args }],
    }) }
    if (input.role !== 'work') return approved(input)
    execution = input.cwd!
    assert.notEqual(execution, f.cwd, '施工不得仍在来源仓库进行')
    writeFileSync(join(execution, 'result.txt'), '成果')
    return { childId: input.attemptId, output: '完成' }
  } }, { allowedChecks: [{ command: process.execPath, args }] })
  try {
    const task = f.store.intake({ source: 'isolated', sessionId: 's', cwd: f.cwd, text: '修改正文' })
    await pipeline.run(task.id)
    const result = f.store.get(task.id)
    assert.equal(result.status, 'delivered', result.stopReason)
    assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '原文')
    assert.equal(readFileSync(join(execution, 'result.txt'), 'utf8'), '成果')
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: f.cwd, encoding: 'utf8' }), '')
    assert.notEqual(realpathSync(join(execution, '.git')), realpathSync(join(f.cwd, '.git')))
    assert.match(result.delivery!.report, new RegExp(execution))
    assert.equal(calls.find(c => c.role === 'review')!.cwd, execution)
  } finally { f.cleanup() }
})

test('实际验证在成果副本运行，写入结果不污染施工现场', async () => {
  const f = fixture()
  try {
    writeFileSync(join(f.cwd, 'result.txt'), '成果')
    const artifact = await capture(f.cwd, undefined, 'work')
    const specs = [{ id: 'c1', command: process.execPath, args: ['-e', "require('node:fs').writeFileSync('result.txt','测试写入'); console.log(process.cwd())"] }]
    const results = await verify(f.cwd, specs, artifact.id, new AbortController().signal, { root: join(f.dir, 'verification') })
    assert.equal(results[0]!.exitCode, 0, results[0]!.output)
    assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '成果', '验证不得污染施工现场')
    assert.ok(!results[0]!.output.trim().endsWith(f.cwd))
  } finally { f.cleanup() }
})

test('验证进程无法读来源外文件、写外部文件或修改 Git 元数据，环境不携带宿主凭据', async () => {
  const f = fixture()
  try {
    const secret = join(f.dir, 'private-token')
    const outside = join(f.dir, 'outside.txt')
    writeFileSync(secret, 'secret')
    const script = [
      "const fs=require('node:fs'),a=require('node:assert');",
      `a.throws(()=>fs.readFileSync(${JSON.stringify(secret)}));`,
      `a.throws(()=>fs.writeFileSync(${JSON.stringify(outside)},'越界'));`,
      "a.throws(()=>fs.writeFileSync('.git/config','破坏'));",
      "a.equal(process.env.ONENPC_TEST_SECRET,undefined); console.log('边界生效');",
    ].join('')
    process.env.ONENPC_TEST_SECRET = 'host-credential'
    const results = await verify(f.cwd, [{ id: 'c1', command: process.execPath, args: ['-e', script] }], 'v', new AbortController().signal, { root: join(f.dir, 'verification') })
    assert.equal(results[0]!.exitCode, 0, results[0]!.output)
    assert.equal(existsSync(outside), false)
    assert.match(readFileSync(join(f.cwd, '.git/config'), 'utf8'), /\[core\]/)
  } finally { delete process.env.ONENPC_TEST_SECRET; f.cleanup() }
})

test('验证默认禁网，不能连接宿主监听端口', async () => {
  const f = fixture()
  try {
    const script = "const net=require('node:net');const s=net.connect(80,'127.0.0.1');const t=setTimeout(()=>process.exit(2),1000);s.on('connect',()=>process.exit(3));s.on('error',e=>{clearTimeout(t);if(!['EPERM','EACCES'].includes(e.code))process.exit(4);console.log('禁网生效')})"
    const results = await verify(f.cwd, [{ id: 'c1', command: process.execPath, args: ['-e', script] }], 'v', new AbortController().signal, { root: join(f.dir, 'verification') })
    assert.equal(results[0]!.exitCode, 0, results[0]!.output)
  } finally { f.cleanup() }
})

test('验证无权向沙箱外进程发信号', async () => {
  const f = fixture()
  const outside = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  try {
    assert.ok(outside.pid)
    const script = `require('node:assert').throws(()=>process.kill(${outside.pid},'SIGTERM'));console.log('信号隔离')`
    const results = await verify(f.cwd, [{ id: 'c1', command: process.execPath, args: ['-e', script] }], 'v', new AbortController().signal, { root: join(f.dir, 'verification') })
    assert.equal(results[0]!.exitCode, 0, results[0]!.output)
    assert.equal(outside.exitCode, null)
  } finally { outside.kill('SIGKILL'); f.cleanup() }
})

test('超时和取消会结束验证，保留输出且不影响施工文件', async () => {
  const f = fixture()
  try {
    for (const cancel of [false, true]) {
      const abort = new AbortController()
      let pid = 0
      const results = await verify(f.cwd, [{ id: 'c1', command: process.execPath, args: ['-e', "console.log('开始验证');setInterval(()=>{},1000)"] }], 'v', abort.signal, {
        root: join(f.dir, 'verification'), timeoutMs: 2000,
        onPid: value => { pid = value; if (cancel) setTimeout(() => abort.abort(), 1000) },
      })
      assert.equal(results[0]!.exitCode, -1)
      assert.match(results[0]!.output, cancel ? /叫停/ : /超时/)
      assert.match(results[0]!.output, /开始验证/)
      assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '原文')
      assert.ok(pid > 0)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }
  } finally { f.cleanup() }
})

test('macOS 候选规则不能禁止 setsid，短命 detached 子进程实际拥有独立进程组', { skip: process.platform !== 'darwin' }, async t => {
  const profile = [
    '(version 1)(deny default)(allow process-exec process-fork sysctl-read)',
    '(allow signal (target same-sandbox))(deny network*)(deny process-info-setcontrol)',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/usr/bin") (subpath "/bin") (subpath ${JSON.stringify(dirname(realpathSync(process.execPath)))}) (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/dtracehelper"))`,
    '(allow file-write* (literal "/dev/null"))',
  ].join('')
  // This trusted probe has no unbounded descendants; the child self-exits even if its parent is killed.
  const script = "const c=require('node:child_process').spawn(process.execPath,['-e',\"console.log('child',process.pid);setTimeout(()=>{},1000)\"],{detached:true,stdio:['ignore','pipe','pipe']});c.stdout.pipe(process.stdout);c.stderr.pipe(process.stderr);c.on('error',()=>process.exit(2));c.on('close',n=>process.exitCode=n)"
  const probe = spawn('/usr/bin/sandbox-exec', ['-p', profile, process.execPath, '-e', script], {
    env: { PATH: dirname(process.execPath) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = '', childPid = 0, pgid = 0
  const timeout = setTimeout(() => probe.kill('SIGKILL'), 3000)
  try {
    await new Promise<void>((done, reject) => {
      probe.stdout.on('data', chunk => {
        output += String(chunk)
        const match = /child (\d+)\n/.exec(output)
        if (match && !childPid) {
          childPid = Number(match[1])
          try { pgid = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(childPid)], { encoding: 'utf8' }).trim()) }
          catch (error) { reject(error) }
        }
      })
      probe.stderr.on('data', chunk => { output += String(chunk) })
      probe.on('error', reject)
      probe.on('close', code => code === 0 ? done() : reject(new Error(`probe exit ${code}: ${output}`)))
    })
    assert.ok(childPid > 0, output)
    assert.equal(pgid, childPid)
    assert.notEqual(pgid, probe.pid)
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
    t.diagnostic(`deny process-info-setcontrol: detached pid=${childPid}, pgid=${pgid}, parent=${probe.pid}; child exited`)
    assert.throws(() => execFileSync('/usr/bin/sandbox-exec', ['-p', `${profile}(deny process-setsid)`, '/usr/bin/true'], {
      encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
    }), (error: unknown) => {
      const result = error as { status: number; stderr: string }
      assert.equal(result.status, 65)
      assert.match(result.stderr, /unbound variable: process-setsid/)
      t.diagnostic('deny process-setsid: profile rejected (65), unbound variable')
      return true
    })
  } finally {
    clearTimeout(timeout)
    if (probe.exitCode === null && probe.signalCode === null) probe.kill('SIGKILL')
  }
})

test('真实 npm 离线脚本仍由 Seatbelt 阻止派生，不能把失败记为多进程支持', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture()
  try {
    const cwd = join(f.dir, 'npm-probe'), scratch = join(f.dir, 'npm-scratch')
    mkdirSync(cwd); mkdirSync(scratch)
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { check: "node -e \"require('node:fs').writeFileSync('ran','yes')\"" } }))
    const npm = realpathSync(join(dirname(process.execPath), 'npm'))
    const result = await runIsolated({
      cwd, scratch, command: npm, args: ['--offline', 'run', 'check'], signal: new AbortController().signal,
      readPaths: [dirname(dirname(npm))], timeoutMs: 5000,
    })
    assert.notEqual(result.exitCode, 0, result.output)
    const logs = readdirSync(join(scratch, 'npm', '_logs')).filter(name => name.endsWith('.log'))
      .map(name => readFileSync(join(scratch, 'npm', '_logs', name), 'utf8')).join('\n')
    assert.match(logs, /Error: spawn EPERM/)
    assert.doesNotMatch(logs, /http fetch/)
    assert.equal(existsSync(join(cwd, 'ran')), false)
    t.diagnostic(`npm --offline run check: exit=${result.exitCode}; ${logs.split('\n').filter(line => /error code EPERM|error syscall spawn/.test(line)).join(' ')}`)
  } finally { f.cleanup() }
})

test('默认 Node test runner 在禁 fork 沙箱内实际失败，不得静默裸跑', { skip: process.platform !== 'darwin' }, async t => {
  const f = fixture()
  try {
    const cwd = join(f.dir, 'node-test-probe'), scratch = join(f.dir, 'node-test-scratch')
    mkdirSync(cwd); mkdirSync(scratch)
    writeFileSync(join(cwd, 'probe.test.cjs'), "require('node:test')('probe',()=>require('node:fs').writeFileSync('ran','yes'))")
    const result = await runIsolated({
      cwd, scratch, command: process.execPath, args: ['--test', 'probe.test.cjs'],
      signal: new AbortController().signal, timeoutMs: 5000,
    })
    assert.notEqual(result.exitCode, 0, result.output)
    assert.match(result.output, /spawn EPERM/)
    assert.equal(existsSync(join(cwd, 'ran')), false)
    t.diagnostic(`node --test: exit=${result.exitCode}; spawn EPERM; test body not executed`)
  } finally { f.cleanup() }
})

test('独立工作区不可重复创建，基线或所有权变化拒绝继续领用', async () => {
  const f = fixture()
  try {
    const reserved = { source: f.cwd, cwd: join(f.dir, 'task', 'repo'), taskId: 'a', token: 't', base: await gitBase(f.cwd), state: 'reserved' as const }
    const ready = await createTaskWorkspace(reserved)
    await assertTaskWorkspace(ready)
    await assert.rejects(createTaskWorkspace(reserved), /EEXIST/)
    writeFileSync(join(f.dir, 'task', 'owner.json'), JSON.stringify({ ...ready, token: 'other' }))
    await assert.rejects(assertTaskWorkspace(ready), /所有权/)
    writeFileSync(join(f.dir, 'task', 'owner.json'), JSON.stringify(ready))
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'changed'], { cwd: ready.cwd })
    await assert.rejects(assertTaskWorkspace(ready), /基线/)
    assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '原文')
  } finally { f.cleanup() }
})

test('验证副本中一条命令的写入不会传给下一条命令', async () => {
  const f = fixture()
  try {
    const results = await verify(f.cwd, [
      { id: 'c1', command: process.execPath, args: ['-e', "require('node:fs').writeFileSync('result.txt','测试缓存')"] },
      { id: 'c2', command: process.execPath, args: ['-e', "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'原文')"] },
    ], 'v', new AbortController().signal, { root: join(f.dir, 'verification') })
    assert.ok(results.every(c => c.exitCode === 0), JSON.stringify(results))
    assert.notEqual(results[0]!.isolation!.cwd, results[1]!.isolation!.cwd)
  } finally { f.cleanup() }
})

test('验证不能派生脱离进程组的后台子进程', async () => {
  const f = fixture()
  try {
    const script = "const denied=e=>{require('node:assert').ok(['EPERM','EACCES'].includes(e.code));console.log('派生已拒绝')};try{const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});c.on('spawn',()=>{c.kill('SIGKILL');process.exitCode=3});c.on('error',denied)}catch(e){denied(e)}"
    const results = await verify(f.cwd, [{ id: 'c1', command: process.execPath, args: ['-e', script] }], 'v', new AbortController().signal, { root: join(f.dir, 'verification') })
    assert.equal(results[0]!.exitCode, 0, results[0]!.output)
  } finally { f.cleanup() }
})

test('多命令验证首条取消仍返回并逐条保存已有输出', async () => {
  const f = fixture()
  try {
    const abort = new AbortController()
    const recorded: unknown[] = []
    const options = {
      root: join(f.dir, 'verification'), onPid: () => setTimeout(() => abort.abort(), 1000),
      onCheck: (check: unknown) => { recorded.push(check) },
    }
    const results = await verify(f.cwd, [
      { id: 'c1', command: process.execPath, args: ['-e', "console.log('取消前证据');setInterval(()=>{},1000)"] },
      { id: 'c2', command: process.execPath, args: ['-e', "console.log('不应执行')"] },
    ], 'v', abort.signal, options)
    assert.equal(results.length, 1)
    assert.equal(recorded.length, 1)
    assert.match(results[0]!.output, /取消前证据/)
    assert.equal(results[0]!.exitCode, -1)
  } finally { f.cleanup() }
})

test('可信外部验证器需要逐命令 readPaths 授权，授权不能覆盖来源目录', async () => {
  const f = fixture()
  try {
    const validator = join(f.dir, 'trusted.cjs')
    writeFileSync(validator, "require('node:assert').equal(require('node:fs').readFileSync('result.txt','utf8'),'原文');console.log('外部验证器')")
    const spec = { id: 'c1', command: process.execPath, args: [validator] }
    const root = join(f.dir, 'verification')
    const denied = await verify(f.cwd, [spec], 'v', new AbortController().signal, { root })
    assert.notEqual(denied[0]!.exitCode, 0)
    const passed = await verify(f.cwd, [spec], 'v', new AbortController().signal, { root, allowed: [{ ...spec, readPaths: [validator] }] })
    assert.equal(passed[0]!.exitCode, 0, passed[0]!.output)
    await assert.rejects(verify(f.cwd, [spec], 'v', new AbortController().signal, { root, allowed: [{ ...spec, readPaths: [f.dir] }] }), /readPaths/)
  } finally { f.cleanup() }
})

test('刑部在多条核验中暂缓仍保存首条实际输出，不累计封驳', async () => {
  const f = fixture()
  let pipeline!: Pipeline
  let stopRequested = false
  let workCalls = 0
  const save = f.store.save.bind(f.store)
  f.store.save = (task, kind, detail) => {
    const saved = save(task, kind, detail)
    if (kind === 'review-validation-started' && !stopRequested) {
      stopRequested = true
      setTimeout(() => { void pipeline.stop(task.id) }, 1000)
    }
    return saved
  }
  const specs = [
    { id: 'c1', command: process.execPath, args: ['-e', "console.log('首条实际输出');setTimeout(()=>{},1800)"] },
    { id: 'c2', command: process.execPath, args: ['-e', "console.log('不应执行')"] },
  ]
  pipeline = new Pipeline(f.store, { async run(input) {
    if (input.role === 'plan') return { childId: input.attemptId, output: '计划', structured: fixtureContract(input, {
      kind: 'change', factors: { files: 1, domains: 1, risk: 'none', parallel: false }, scope: ['result.txt'],
      criteria: [{ id: 'ac1', text: '正文改动' }], checks: specs,
    }) }
    if (input.role !== 'work') return approved(input)
    workCalls++
    writeFileSync(join(input.cwd!, 'result.txt'), '成果')
    return { childId: input.attemptId, output: '施工完成' }
  } }, { allowedChecks: specs })
  try {
    const task = f.store.intake({ source: 'cancel-verification', text: '修改正文', sessionId: 's', cwd: f.cwd })
    await pipeline.run(task.id)
    const result = f.store.get(task.id)
    assert.equal(result.status, 'stopped')
    assert.equal(result.checks.length, 1)
    assert.match(result.checks[0]!.output, /首条实际输出/)
    assert.equal(result.checks[0]!.exitCode, -1)
    assert.equal(result.rejections, 0)
    assert.equal(result.activeValidation, undefined)
    assert.equal(result.workspaceLease, undefined)
    assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), '原文')
    assert.equal(result.delivery, undefined)
    await pipeline.resume(task.id)
    const resumed = f.store.get(task.id)
    assert.equal(resumed.status, 'delivered', resumed.stopReason)
    assert.equal(resumed.rejections, 0)
    assert.equal(resumed.checks.length, 3)
    assert.equal(resumed.checks.filter(c => c.purpose === 'review' && !c.interrupted).length, 2)
    assert.equal(workCalls, 1)
    assert.equal(resumed.checks[0]!.interrupted, 'cancelled')
  } finally { f.cleanup() }
})
