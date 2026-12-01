/** Segmented Move readiness logs for readiness-tax measurement (P1.1). */

export type MoveTimingSegment =
  | 'snapshot'
  | 'sandbox_ready'
  | 'npm_ci'
  /** Plugin tarball install after a successful (or reused) locked `npm ci` tree. */
  | 'npm_plugin'
  | 'dsh_web_listen'
  | 'dsh_web_health'
  | 'mode_cloud'
  | 'move_total'

export function elapsedMs(startedAt: number, now = Date.now()): number {
  return Math.max(0, now - startedAt)
}

/** One line on stderr so Windows / CI operators can scrape wall clocks without secrets. */
export function logMoveTiming(segment: MoveTimingSegment, ms: number, detail?: Record<string, string | number | boolean>): void {
  const extra = detail === undefined ? '' : ` ${JSON.stringify(detail)}`
  process.stderr.write(`dsh-blaxel move timing: ${segment}=${ms}ms${extra}\n`)
}

export async function timeMoveSegment<T>(segment: MoveTimingSegment, work: () => Promise<T>, detail?: Record<string, string | number | boolean>): Promise<T> {
  const startedAt = Date.now()
  try {
    return await work()
  } finally {
    logMoveTiming(segment, elapsedMs(startedAt), detail)
  }
}
