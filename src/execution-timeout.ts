export class ExecutionTimeoutError extends Error {
  readonly code = 'execution-interrupted'
  readonly kind: 'idle' | 'total'
  constructor(kind: 'idle' | 'total') {
    super(kind === 'idle' ? '角色执行连续无活动超时' : '角色执行超时：超过总时限')
    this.kind = kind
  }
}

/** 活动只延长空闲窗口；总时限和来源取消始终生效。 */
export async function waitForExecution<T>(run: Promise<T>, options: {
  timeoutMs: number
  idleTimeoutMs: number
  signal: AbortSignal
  watch: (touch: () => void) => () => void
}): Promise<T> {
  for (const value of [options.timeoutMs, options.idleTimeoutMs]) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error('执行超时必须为有效的正整数毫秒')
  }
  let total: ReturnType<typeof setTimeout> | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  let unwatch: (() => void) | undefined
  let lastActivity = performance.now()
  try {
    return await Promise.race([run, new Promise<never>((_resolve, reject) => {
      // 不为每个流块重建定时器或写台账；到期时按实际最后活动重新计时。
      const checkIdle = () => {
        const remaining = options.idleTimeoutMs - (performance.now() - lastActivity)
        if (remaining <= 0) reject(new ExecutionTimeoutError('idle'))
        else idle = setTimeout(checkIdle, remaining)
      }
      total = setTimeout(() => reject(new ExecutionTimeoutError('total')), options.timeoutMs)
      idle = setTimeout(checkIdle, options.idleTimeoutMs)
      cancel = () => reject(options.signal.reason ?? new Error('旨意已叫停'))
      unwatch = options.watch(() => { lastActivity = performance.now() })
      if (options.signal.aborted) cancel()
      else options.signal.addEventListener('abort', cancel, { once: true })
    })])
  } finally {
    clearTimeout(total)
    clearTimeout(idle)
    if (cancel) options.signal.removeEventListener('abort', cancel)
    unwatch?.()
  }
}
