import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runContainer, recoverContainer, executeContainerCli, type ContainerReference, type ContainerExec,
  type ContainerExecResult, type ContainerRuntime,
} from '../src/container.ts'

const id = 'a'.repeat(64)
const imageId = `sha256:${'f'.repeat(64)}`
const image = `example.invalid/validator@sha256:${'b'.repeat(64)}`
const ok = (stdout = ''): ContainerExecResult => ({ exitCode: 0, stdout, stderr: '' })
const absent = (): ContainerExecResult => ({ exitCode: 1, stdout: '', stderr: `Error: No such container: ${id}` })

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'npc-oci-')))
  const cwd = join(root, 'verification 空格'), scratch = join(root, 'scratch'), source = join(root, 'source')
  await Promise.all([cwd, scratch, source].map(p => mkdir(p)))
  const runtime: ContainerRuntime = { kind: 'docker', executable: '/usr/bin/true', image }
  return {
    root, cwd, scratch, source, runtime,
    input: { runtime, cwd, scratch, command: ['/usr/bin/true'], taskId: 'task', executionId: 'exec', signal: new AbortController().signal },
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

function harness(options: {
  start?: ContainerExecResult
  inspect?: 'foreign' | 'error' | 'missing' | 'malformed'
  removeFail?: boolean
  afterRemove?: 'exists' | 'error'
  create?: ContainerExecResult
  unsafe?: 'extra-mount' | 'host-pid' | 'no-memory' | 'writable-root' | 'privileged' | 'running'
  identity?: 'id' | 'name' | 'task' | 'execution'
  containerExitCode?: number
  podmanCaps?: boolean
  state?: Record<string, unknown>
  contract?: 'entrypoint' | 'cmd' | 'path' | 'args' | 'env' | 'missing-env' | 'duplicate-env'
  imageEnv?: string[]
  initialState?: Record<string, unknown>
  imageInspect?: ContainerExecResult
  drift?: 'image' | 'missing-image' | 'workdir' | 'cap-add' | 'restart' | 'restart-retries' | 'effective-caps' | 'bounding-caps'
} = {}) {
  let ref: ContainerReference, removed = false, finishes = 0, started = false
  let createArgs: string[] = []
  const calls: { args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = []
  const mounts = () => createArgs.filter(a => a.startsWith('type=bind,')).map(a => {
    const parts = Object.fromEntries(a.split(',').filter(p => p.includes('=')).map(p => p.split('=')))
    return { Type: 'bind', Source: parts.src, Destination: parts.dst, RW: true }
  })
  const command = () => {
    if (!createArgs.length) return ['/usr/bin/true']
    const tail = createArgs.slice(createArgs.indexOf(image) + 1)
    const entry = createArgs.find(arg => arg.startsWith('--entrypoint='))!.slice('--entrypoint='.length)
    return entry ? [entry, ...tail] : tail
  }
  const env = () => {
    const merged = new Map((options.imageEnv ?? ['PATH=/usr/local/bin:/usr/bin:/bin']).map(value => {
      const split = value.indexOf('=')
      return [value.slice(0, split), value.slice(split + 1)]
    }))
    createArgs.forEach((value, index) => {
      if (value === '--env') {
        const entry = createArgs[index + 1]!, split = entry.indexOf('=')
        merged.set(entry.slice(0, split), entry.slice(split + 1))
      }
    })
    return [...merged].map(([key, value]) => `${key}=${value}`)
  }
  const inspect = () => ok(JSON.stringify([{
    Id: options.identity === 'id' ? 'e'.repeat(64) : id, Name: options.identity === 'name' ? '/other' : `/${ref.name}`,
    Image: options.drift === 'missing-image' ? undefined : options.drift === 'image' ? `sha256:${'e'.repeat(64)}` : imageId,
    Path: options.contract === 'path' ? '/bin/other' : command()[0],
    Args: options.contract === 'args' ? ['other'] : command().slice(1),
    Config: {
      WorkingDir: options.drift === 'workdir' ? '/scratch' : '/verification',
      Entrypoint: options.contract === 'entrypoint' ? ['/bin/other'] :
        createArgs.includes('--entrypoint=') ? [] : [command()[0]],
      Cmd: options.contract === 'cmd' ? ['other'] :
        createArgs.includes('--entrypoint=') ? command() : command().slice(1),
      Env: options.contract === 'missing-env' ? undefined : [
        ...env(), ...(options.contract === 'env' ? ['FOREIGN=1'] : []),
        ...(options.contract === 'duplicate-env' ? ['HOME=/host'] : []),
      ],
      Labels: {
      'dsh.onenpc.task': options.identity === 'task' ? 'other' : ref.taskId,
      'dsh.onenpc.execution': options.identity === 'execution' ? 'other' : ref.executionId,
      'dsh.onenpc.token': options.inspect === 'foreign' ? 'other' : ref.token,
    } },
    State: {
      Status: started ? 'exited' : createArgs.includes('--pid=private') ? 'configured' : 'created',
      Running: options.unsafe === 'running',
      ExitCode: started ? options.containerExitCode ?? 0 : 0, Error: '',
      StartedAt: started ? '2026-11-23T00:00:00.000000001Z' : '0001-01-01T00:00:00Z',
      FinishedAt: started ? '2026-11-23T00:00:01.000000001Z' : '0001-01-01T00:00:00Z',
      ...(started ? options.state : options.initialState),
    },
    HostConfig: {
      ReadonlyRootfs: options.unsafe !== 'writable-root', Privileged: options.unsafe === 'privileged',
      NetworkMode: 'none', PidMode: options.unsafe === 'host-pid' ? 'host' : '', IpcMode: 'private',
      PidsLimit: 128, Memory: options.unsafe === 'no-memory' ? 0 : 512 * 1024 * 1024,
      MemorySwap: 512 * 1024 * 1024, CapDrop: options.podmanCaps ? ['CAP_CHOWN', 'CAP_DAC_OVERRIDE'] : ['ALL'], SecurityOpt: ['no-new-privileges'],
      CapAdd: options.drift === 'cap-add' ? ['SYS_ADMIN'] : null,
      RestartPolicy: { Name: options.drift === 'restart' ? 'always' : 'no', MaximumRetryCount: options.drift === 'restart-retries' ? 1 : 0 },
    },
    ...(options.podmanCaps || createArgs.includes('--pid=private') ? {
      EffectiveCaps: options.drift === 'effective-caps' ? ['CAP_SYS_ADMIN'] : [],
      BoundingCaps: options.drift === 'bounding-caps' ? ['CAP_SYS_ADMIN'] : [],
    } : {}),
    Mounts: [...mounts(), ...(options.unsafe === 'extra-mount' ? [{ Type: 'volume', Source: '/host/secret', Destination: '/extra', RW: true }] : [])],
  }]))
  const exec: ContainerExec = async (_program, args, opts) => {
    calls.push({ args: [...args], env: opts.env, cwd: opts.cwd })
    assert.ok(ref, 'must persist reserved identity before any CLI call')
    if (args.includes('image') && args.includes('inspect')) return options.imageInspect ?? ok(JSON.stringify([{
      Id: imageId, RepoDigests: [image],
      Config: { Env: options.imageEnv ?? ['PATH=/usr/local/bin:/usr/bin:/bin'] },
    }]))
    if (args.includes('create')) { createArgs = [...args]; return options.create ?? ok(`${id}\n`) }
    if (args.includes('inspect')) {
      if (options.inspect === 'missing') return absent()
      if (options.inspect === 'error' || (removed && options.afterRemove === 'error')) return { exitCode: 1, stdout: '', stderr: 'Cannot connect to daemon' }
      if (options.inspect === 'malformed') return ok('{}')
      return removed && options.afterRemove !== 'exists' ? absent() : inspect()
    }
    if (args.includes('start')) { started = true; return options.start ?? ok('verified\n') }
    if (args.includes('rm')) {
      removed = !options.removeFail
      return options.removeFail ? { exitCode: 1, stdout: '', stderr: 'remove failed' } : ok(id)
    }
    throw new Error(`unexpected command: ${args.join(' ')}`)
  }
  return {
    exec, calls, get ref() { return ref! }, get finishes() { return finishes },
    onReserve(value: ContainerReference) { ref = value },
    onFinish() { finishes++ },
  }
}

for (const drift of ['image', 'missing-image', 'workdir', 'cap-add', 'restart', 'restart-retries'] as const) {
  test(`实际镜像、工作目录及权限漂移在启动前拒绝并精确清理：${drift}`, async () => {
    const f = await fixture(), h = harness({ drift })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve })
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.ok(!h.calls.some(c => c.args.includes('start')))
      assert.ok(h.calls.some(c => c.args.includes('rm')))
    } finally { await f.cleanup() }
  })
}

for (const identity of [
  { Id: undefined, RepoDigests: [image] },
  { Id: 'tag-only', RepoDigests: [image] },
  { Id: imageId, RepoDigests: [] },
  { Id: imageId, RepoDigests: [`other.invalid/validator@sha256:${'b'.repeat(64)}`] },
]) {
  test(`固定镜像身份缺失或不匹配禁止 create：${JSON.stringify(identity)}`, async () => {
    const f = await fixture(), h = harness({ imageInspect: ok(JSON.stringify([{ ...identity, Config: { Env: [] } }])) })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve })
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.ok(!h.calls.some(c => c.args.includes('create')))
    } finally { await f.cleanup() }
  })
}

for (const drift of ['effective-caps', 'bounding-caps'] as const) {
  test(`Podman 即使 CapDrop=ALL 仍拒绝实际权限漂移：${drift}`, async () => {
    const f = await fixture(), h = harness({ drift })
    try {
      const result = await runContainer({ ...f.input, runtime: { ...f.runtime, kind: 'podman' }, exec: h.exec, onReserve: h.onReserve })
      assert.equal(result.interrupted, 'start-failed')
      assert.ok(!h.calls.some(c => c.args.includes('start')))
      assert.equal(result.termination, 'confirmed')
    } finally { await f.cleanup() }
  })
}

test('Podman 实际无前缀 Image ID 与空 restart policy 据实规范，Docker 不接受该 ID 结构', async () => {
  const f = await fixture()
  try {
    for (const kind of ['docker', 'podman'] as const) {
      const h = harness()
      const exec: ContainerExec = async (program, args, options) => {
        const result = await h.exec(program, args, options)
        if (result.exitCode !== 0 || !args.includes('inspect')) return result
        const data = JSON.parse(result.stdout)
        if (args.includes('image')) data[0].Id = imageId.slice('sha256:'.length)
        else {
          data[0].Image = imageId.slice('sha256:'.length)
          data[0].HostConfig.RestartPolicy.Name = ''
        }
        return { ...result, stdout: JSON.stringify(data) }
      }
      const result = await runContainer({ ...f.input, runtime: { ...f.runtime, kind }, exec, onReserve: h.onReserve })
      assert.equal(result.exitCode, kind === 'podman' ? 0 : -1)
      assert.equal(h.calls.some(c => c.args.includes('start')), kind === 'podman')
    }
  } finally { await f.cleanup() }
})

test('离线 create/inspect/start/rm/inspect 合同只挂载两份目录，不继承凭据', async () => {
  const f = await fixture(), h = harness()
  process.env.ONENPC_CONTAINER_SECRET = 'do-not-forward'
  try {
    const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
    assert.equal(result.exitCode, 0)
    assert.equal(result.output, 'verified\n')
    assert.equal(result.termination, 'confirmed')
    assert.equal(h.finishes, 1)
    assert.match(h.ref.name, /^onenpc-[a-f0-9]{32}$/)
    assert.match(h.ref.token, /^[a-f0-9]{64}$/)
    const createCall = h.calls.find(c => c.args.includes('create'))!
    assert.deepEqual(h.calls.map(c => c.args[0]), ['image', 'create', 'container', 'start', 'container', 'container', 'rm', 'container'])
    const args = createCall.args
    for (const flag of ['--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--ipc=private', '--pids-limit=128', '--memory=512m']) assert.ok(args.includes(flag), flag)
    assert.ok(!args.some(arg => arg.startsWith('--pid=')), 'Docker 默认使用私有 PID namespace')
    assert.equal(args.filter(a => a === '--mount').length, 2)
    assert.ok(args.includes(`type=bind,src=${f.cwd},dst=/verification,rw`))
    assert.ok(args.includes(`type=bind,src=${f.scratch},dst=/scratch,rw`))
    assert.ok(!args.join(' ').includes(f.source))
    assert.ok(args.includes('--entrypoint=/usr/bin/true'))
    assert.equal(args.at(-1), image)
    assert.ok(!args.includes('--rm'), 'must retain container until cleanup proof')
    for (const call of h.calls) {
      assert.equal(call.env.ONENPC_CONTAINER_SECRET, undefined)
      assert.equal(call.env.DOCKER_HOST, undefined)
      assert.equal(call.env.DOCKER_CONTEXT, undefined)
      assert.notEqual(call.cwd, f.cwd)
    }
  } finally { delete process.env.ONENPC_CONTAINER_SECRET; await f.cleanup() }
})

for (const interrupted of ['cancelled', 'timeout', 'output-limit', 'start-failed'] as const) {
  test(`${interrupted} 必须 force rm 后确认消失才完成`, async () => {
    const f = await fixture(), h = harness({ start: { exitCode: -1, stdout: 'partial', stderr: '', interrupted } })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
      assert.equal(result.exitCode, -1)
      assert.equal(result.interrupted, interrupted)
      assert.equal(result.output, 'partial')
      assert.equal(result.termination, 'confirmed')
      assert.equal(h.finishes, 1)
      assert.ok(h.calls.find(c => c.args[0] === 'rm')!.args.includes('--force'))
    } finally { await f.cleanup() }
  })
}

for (const options of [
  { inspect: 'foreign' }, { inspect: 'error' }, { inspect: 'missing' }, { inspect: 'malformed' },
  { removeFail: true }, { afterRemove: 'exists' }, { afterRemove: 'error' },
] as const) {
  test(`无法证明精确终止则保留 journal：${JSON.stringify(options)}`, async () => {
    const f = await fixture(), h = harness(options)
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
      assert.equal(result.termination, 'unknown')
      assert.equal(result.exitCode, -1)
      assert.equal(h.finishes, 0)
      if (options.inspect) assert.ok(!h.calls.some(c => c.args.includes('start') || c.args.includes('rm')))
    } finally { await f.cleanup() }
  })
}

test('create 响应丢失仍按预留 name 核对并清理，缺失不能猜测未启动', async () => {
  const f = await fixture()
  try {
    for (const missing of [false, true]) {
      const h = harness({ create: { exitCode: -1, stdout: '', stderr: 'lost response', interrupted: 'timeout' }, ...(missing ? { inspect: 'missing' as const } : {}) })
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
      assert.equal(result.termination, missing ? 'unknown' : 'confirmed')
      assert.equal(h.finishes, missing ? 0 : 1)
      assert.ok(!h.calls.some(c => c.args.includes('start')))
    }
  } finally { await f.cleanup() }
})

test('恢复严格核对 task/execution/token/name/id，不存在也 unknown', async () => {
  const f = await fixture()
  try {
    for (const mode of [undefined, 'foreign', 'missing'] as const) {
      const h = harness({ inspect: mode })
      h.onReserve({ name: `onenpc-${'c'.repeat(32)}`, token: 'd'.repeat(64), taskId: 'task', executionId: 'exec', id })
      const result = await recoverContainer({ runtime: f.runtime, reference: h.ref, exec: h.exec, onFinish: h.onFinish })
      assert.equal(result.termination, mode ? 'unknown' : 'confirmed')
      assert.equal(h.finishes, mode ? 0 : 1)
      assert.ok(!h.calls.some(c => c.args.includes('start')))
    }
  } finally { await f.cleanup() }
})

for (const identity of ['id', 'name', 'task', 'execution'] as const) {
  test(`恢复身份 ${identity} 不匹配时绝不清理`, async () => {
    const f = await fixture(), h = harness({ identity })
    try {
      h.onReserve({ name: `onenpc-${'c'.repeat(32)}`, token: 'd'.repeat(64), taskId: 'task', executionId: 'exec', id })
      const result = await recoverContainer({ runtime: f.runtime, reference: h.ref, exec: h.exec, onFinish: h.onFinish })
      assert.equal(result.termination, 'unknown')
      assert.equal(h.finishes, 0)
      assert.ok(!h.calls.some(c => c.args.includes('rm')))
    } finally { await f.cleanup() }
  })
}

test('命令退出码取自容器状态而不是 attach CLI 状态', async () => {
  const f = await fixture(), h = harness({ containerExitCode: 7 })
  try {
    const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve })
    assert.equal(result.exitCode, 7)
    assert.equal(result.interrupted, undefined)
    assert.equal(result.termination, 'confirmed')
  } finally { await f.cleanup() }
})

for (const kind of ['docker', 'podman'] as const) {
  for (const state of [
    { Status: 'created' }, { Status: 'dead' }, { Status: 'restarting' }, { Status: 'paused' },
    { Status: 'exited', Running: true }, { Status: 'exited', Error: 'exec failed' },
    { StartedAt: '0001-01-01T00:00:00Z' }, { FinishedAt: '0001-01-01T00:00:00Z' },
    { StartedAt: '' }, { FinishedAt: 'not-a-date' },
    { StartedAt: '2026-11-23T00:00:02Z' },
    { StartedAt: '2026-11-23T00:00:00.000000002Z', FinishedAt: '2026-11-23T00:00:00.000000001Z' },
    { Paused: true }, { Restarting: true }, { Dead: true }, { OOMKilled: true },
  ]) {
    test(`${kind} 不把未完成或状态矛盾容器当验证成功：${JSON.stringify(state)}`, async () => {
      const f = await fixture(), h = harness({ state })
      try {
        const result = await runContainer({ ...f.input, runtime: { ...f.runtime, kind }, exec: h.exec, onReserve: h.onReserve })
        assert.equal(result.exitCode, -1)
        assert.equal(result.interrupted, 'start-failed')
        assert.equal(result.termination, 'confirmed')
      } finally { await f.cleanup() }
    })
  }
}

test('start CLI 非零或异常即使 inspect exited/0 也明确失败', async () => {
  const f = await fixture()
  try {
    for (const throws of [false, true]) {
      const h = harness({ start: { exitCode: 125, stdout: '', stderr: 'start failed' } })
      const exec: ContainerExec = (program, args, options) => {
        if (throws && args.includes('start')) throw new Error('start exception')
        return h.exec(program, args, options)
      }
      const result = await runContainer({ ...f.input, exec, onReserve: h.onReserve })
      assert.equal(result.exitCode, -1)
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.match(result.output, /start (failed|exception)/)
    }
  } finally { await f.cleanup() }
})

for (const initialState of [
  { Status: 'exited' }, { Status: 'dead' }, { Error: 'create failed' },
  { StartedAt: '2026-11-23T00:00:00Z' }, { FinishedAt: '2026-11-23T00:00:01Z' },
  { StartedAt: undefined }, { FinishedAt: 'invalid' },
]) {
  test(`创建核对必须为尚未启动的 created：${JSON.stringify(initialState)}`, async () => {
    const f = await fixture(), h = harness({ initialState })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve })
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.ok(!h.calls.some(c => c.args.includes('start')))
    } finally { await f.cleanup() }
  })
}

for (const imageInspect of [
  ok('{}'), ok('[{"Config":{}}]'), ok('[{"Config":{"Env":"PATH=/usr/bin"}}]'),
  ok('[{"Config":{"Env":["PATH=/usr/bin","PATH=/bin"]}}]'),
  { exitCode: 1, stdout: '', stderr: 'image not found' },
]) {
  test(`镜像环境基线未知或无效必须在 create 前失败：${JSON.stringify(imageInspect)}`, async () => {
    const f = await fixture(), h = harness({ imageInspect })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.equal(h.finishes, 1)
      assert.ok(!h.calls.some(c => c.args.includes('create') || c.args.includes('rm')))
    } finally { await f.cleanup() }
  })
}

for (const contract of ['entrypoint', 'cmd', 'path', 'args', 'env', 'missing-env', 'duplicate-env'] as const) {
  test(`完整实际入口/argv/env 合同不匹配时不启动：${contract}`, async () => {
    const f = await fixture(), h = harness({ contract })
    try {
      const result = await runContainer({ ...f.input, command: ['/bin/echo', 'exact', '--flag'], exec: h.exec, onReserve: h.onReserve })
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.ok(!h.calls.some(c => c.args.includes('start')))
    } finally { await f.cleanup() }
  })
}

for (const entry of [
  'NODE_OPTIONS=--require=/verification/evil', 'NODE_PATH=/scratch', 'BASH_ENV=/scratch/evil',
  'ENV=/verification/evil', 'LD_PRELOAD=/scratch/evil', 'LD_LIBRARY_PATH=/scratch',
  'DYLD_INSERT_LIBRARIES=/scratch/evil', 'DYLD_LIBRARY_PATH=/scratch',
  'PYTHONPATH=/verification', 'PYTHONHOME=/scratch', 'RUBYOPT=-r/scratch/evil',
  'PERL5OPT=-Mbad', 'JAVA_TOOL_OPTIONS=-agentpath:/scratch/evil',
  'PATH=/verification:/usr/bin', 'PATH=.:/usr/bin', 'PATH=/scratch/bin',
  'npm_config_userconfig=/verification/.npmrc',
]) {
  test(`拒绝镜像危险继承环境而不是误认为 --env 已清空：${entry}`, async () => {
    const f = await fixture(), h = harness({ imageEnv: [entry] })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
      assert.equal(result.exitCode, -1)
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.equal(h.finishes, 1)
      assert.ok(!h.calls.some(c => c.args.includes('create') || c.args.includes('start')))
    } finally { await f.cleanup() }
  })
}

test('安全镜像环境合并显式值且核对全量 Config.Env', async () => {
  const f = await fixture(), h = harness({ imageEnv: ['HOME=/root', 'PATH=/usr/bin:/bin', 'LANG=C', 'VERSION=1'] })
  try {
    const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve })
    assert.equal(result.exitCode, 0)
    assert.equal(result.interrupted, undefined)
  } finally { await f.cleanup() }
})

test('Podman 展开的 CapDrop 由空 EffectiveCaps/BoundingCaps 核实无权限', async () => {
  const f = await fixture(), h = harness({ podmanCaps: true })
  try {
    const result = await runContainer({ ...f.input, runtime: { ...f.runtime, kind: 'podman' }, exec: h.exec, onReserve: h.onReserve })
    assert.equal(result.exitCode, 0)
    assert.equal(result.termination, 'confirmed')
    assert.ok(h.calls.find(c => c.args.includes('create'))!.args.includes('--pid=private'))
  } finally { await f.cleanup() }
})

test('仅 Podman 启动前接受 configured，Docker 不接受；完成仍必须 exited', async () => {
  const f = await fixture()
  try {
    for (const kind of ['docker', 'podman'] as const) {
      const h = harness({ initialState: { Status: 'configured' } })
      const result = await runContainer({ ...f.input, runtime: { ...f.runtime, kind }, exec: h.exec, onReserve: h.onReserve })
      assert.equal(result.exitCode, kind === 'podman' ? 0 : -1)
      assert.equal(result.interrupted, kind === 'podman' ? undefined : 'start-failed')
      assert.equal(h.calls.some(c => c.args.includes('start')), kind === 'podman')
    }
  } finally { await f.cleanup() }
})

test('管理员配置与命令边界在调用 CLI 前拒绝', async () => {
  const f = await fixture()
  try {
    const localRuntime = join(f.cwd, 'runtime')
    await writeFile(localRuntime, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const alias = join(f.root, 'runtime-alias')
    await symlink(localRuntime, alias)
    const invalid = [
      { runtime: { ...f.runtime, executable: 'docker' } },
      { runtime: { ...f.runtime, executable: localRuntime } },
      { runtime: { ...f.runtime, executable: alias } },
      { runtime: { ...f.runtime, image: 'alpine:latest' } },
      { runtime: { ...f.runtime, endpoint: 'tcp://localhost:2375' } },
      { runtime: { ...f.runtime, endpoint: 'unix://relative' } },
      { runtime: { ...f.runtime, pidsLimit: 0 } },
      { runtime: { ...f.runtime, memoryMb: Infinity } },
      { command: [] }, { command: ['--privileged'] }, { command: ['sh'] },
      { command: ['/bin/sh', '\0'] }, { cwd: f.root },
      { scratch: f.cwd }, { readPaths: [f.source] }, { source: f.source },
      { timeoutMs: 0 }, { outputLimit: -1 },
      { forbiddenPaths: [f.source, f.root] },
      { command: ['/verification/check'] }, { command: ['/scratch/check'] },
      { command: ['//verification/./check'] }, { command: ['/scratch//check'] },
      { runtime: { ...f.runtime, flags: ['--privileged'] } },
    ]
    for (const override of invalid) {
      const h = harness()
      await assert.rejects(runContainer({ ...f.input, ...override, exec: h.exec, onReserve: h.onReserve }))
      assert.equal(h.calls.length, 0, JSON.stringify(override))
    }
  } finally { await f.cleanup() }
})

for (const unsafe of ['extra-mount', 'host-pid', 'no-memory', 'writable-root', 'privileged', 'running'] as const) {
  test(`daemon 返回不安全配置不启动且清理：${unsafe}`, async () => {
    const f = await fixture(), h = harness({ unsafe })
    try {
      const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onFinish: h.onFinish })
      assert.equal(result.interrupted, 'start-failed')
      assert.equal(result.termination, 'confirmed')
      assert.ok(!h.calls.some(c => c.args.includes('start')))
      assert.ok(h.calls.some(c => c.args.includes('rm')))
    } finally { await f.cleanup() }
  })
}

test('默认 exec 实际有界收集输出并处理超时、取消和输出超限', async () => {
  const f = await fixture()
  try {
    for (const mode of ['timeout', 'cancelled', 'output-limit'] as const) {
      const abort = new AbortController()
      // 给真实 Node 启动留余量；这里验证终止行为，不把 100ms 启动速度作为合同。
      const cancel = mode === 'cancelled' ? setTimeout(() => abort.abort(), 2000) : undefined
      try {
        const result = await executeContainerCli(process.execPath, [
          '-e', mode === 'output-limit' ? "console.log('x'.repeat(10000));setInterval(()=>{},1000)" : "console.log(process.pid);setInterval(()=>{},1000)",
        ], { cwd: f.root, env: {}, signal: abort.signal, timeoutMs: mode === 'timeout' ? 2000 : 10000, outputLimit: 128 })
        assert.equal(result.interrupted, mode)
        assert.equal(result.exitCode, -1)
        assert.ok(Buffer.byteLength(result.stdout + result.stderr) <= 128)
        if (mode !== 'output-limit') {
          const pid = Number(result.stdout.trim())
          assert.ok(pid > 0)
          assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
        }
      } finally { clearTimeout(cancel) }
    }
  } finally { await f.cleanup() }
})

test('取消在预留后或 ID 持久化时到达不启动；已取消的 exec 不派生 CLI', async () => {
  const f = await fixture()
  try {
    for (const phase of ['reserve', 'created'] as const) {
      const h = harness(), abort = new AbortController()
      const result = await runContainer({
        ...f.input, signal: abort.signal, exec: h.exec,
        onReserve(ref) { h.onReserve(ref); if (phase === 'reserve') abort.abort() },
        onCreated() { if (phase === 'created') abort.abort() }, onFinish: h.onFinish,
      })
      assert.equal(result.interrupted, 'cancelled')
      assert.equal(result.termination, 'confirmed')
      assert.equal(h.finishes, 1)
      assert.ok(!h.calls.some(c => c.args.includes('start')))
      if (phase === 'reserve') assert.equal(h.calls.length, 0)
      else assert.ok(h.calls.some(c => c.args.includes('rm')))
    }
    const abort = new AbortController()
    abort.abort()
    const result = await executeContainerCli('/not-existing-cli', [], {
      cwd: f.root, env: {}, signal: abort.signal, timeoutMs: 1000, outputLimit: 1000,
    })
    assert.equal(result.interrupted, 'cancelled')
    assert.equal(result.stderr, '')
  } finally { await f.cleanup() }
})

test('Docker 和 Podman unix endpoint 使用各自全局 CLI 参数，不传 shell 字符串', async () => {
  const f = await fixture()
  try {
    for (const kind of ['docker', 'podman'] as const) {
      const h = harness()
      const result = await runContainer({
        ...f.input, runtime: { ...f.runtime, kind, endpoint: 'unix:///tmp/admin.sock' },
        command: ['/bin/echo', '--privileged', 'a;$(touch /host)'],
        exec: h.exec, onReserve: h.onReserve,
      })
      assert.equal(result.termination, 'confirmed')
      assert.deepEqual(h.calls[0]!.args.slice(0, kind === 'docker' ? 2 : 3),
        kind === 'docker' ? ['--host', 'unix:///tmp/admin.sock'] : ['--remote', '--url', 'unix:///tmp/admin.sock'])
      const createdArgs = h.calls.find(c => c.args.includes('create'))!.args
      assert.ok(createdArgs.includes('--entrypoint=/bin/echo'))
      assert.deepEqual(createdArgs.slice(-3), [image, '--privileged', 'a;$(touch /host)'])
    }
  } finally { await f.cleanup() }
})

test('预留持久化失败不创建容器；ID 持久化失败只清理不启动', async () => {
  const f = await fixture()
  try {
    const h = harness()
    await assert.rejects(runContainer({ ...f.input, exec: h.exec, onReserve: () => { throw new Error('journal failed') } }), /journal failed/)
    assert.equal(h.calls.length, 0)
    const result = await runContainer({ ...f.input, exec: h.exec, onReserve: h.onReserve, onCreated: () => { throw new Error('journal failed') }, onFinish: h.onFinish })
    assert.equal(result.interrupted, 'start-failed')
    assert.equal(result.termination, 'confirmed')
    assert.ok(!h.calls.some(c => c.args.includes('start')))
  } finally { await f.cleanup() }
})

test('真实 OCI daemon：detached 后代取消后停止写入并确认容器消失', {
  skip: !process.env.ONENPC_TEST_OCI_EXECUTABLE || !process.env.ONENPC_TEST_OCI_IMAGE
    ? '未配置可信 CLI 与本地 digest 镜像，无 daemon 真机验收' : false,
}, async t => {
  const f = await fixture(), abort = new AbortController()
  let reference: ContainerReference | undefined
  try {
    const runtime: ContainerRuntime = {
      kind: process.env.ONENPC_TEST_OCI_KIND === 'podman' ? 'podman' : 'docker',
      executable: process.env.ONENPC_TEST_OCI_EXECUTABLE!,
      image: process.env.ONENPC_TEST_OCI_IMAGE!, endpoint: process.env.ONENPC_TEST_OCI_ENDPOINT,
    }
    // The administrator-provided offline image must contain Node at this path.
    const script = "const cp=require('node:child_process');cp.spawn(process.execPath,['-e',\"const fs=require('node:fs');setInterval(()=>fs.appendFileSync('/verification/heartbeat','x'),20)\"],{detached:true,stdio:'ignore'}).unref();console.log('parent-ready');setInterval(()=>{},1000)"
    const result = await runContainer({
      ...f.input, runtime, command: ['/usr/local/bin/node', '-e', script], signal: abort.signal, timeoutMs: 15_000,
      onReserve(value) { reference = value },
      onCreated() { setTimeout(() => abort.abort(), 2000) },
    })
    assert.equal(result.interrupted, 'cancelled', result.output)
    assert.match(result.output, /parent-ready/)
    assert.equal(result.termination, 'confirmed', result.detail)
    const { readFile } = await import('node:fs/promises')
    const before = await readFile(join(f.cwd, 'heartbeat'), 'utf8')
    assert.ok(before.length > 0, 'detached child actually ran')
    await new Promise(r => setTimeout(r, 200))
    assert.equal(await readFile(join(f.cwd, 'heartbeat'), 'utf8'), before)
    const recovered = await recoverContainer({ runtime, reference: reference! })
    assert.equal(recovered.termination, 'unknown', 'missing after restart is not termination evidence')
    t.diagnostic(`真实 ${runtime.kind} detached 取消已确认`)
  } finally { await f.cleanup() }
})
