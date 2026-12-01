/** Segmented wall-clock logs for readiness-tax (Move) and agent (llm vs tools) measurement. */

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

/** Per-call / per-turn Agent path segments (P1.4 flash LLM vs tools split). */
export type AgentTimingSegment =
  | 'llm'
  | 'tools'
  | 'turn_llm'
  | 'turn_tools'
  | 'turn_total'

export type TimingScope = 'move' | 'agent'

export type TimingDetail = Record<string, string | number | boolean>

export function elapsedMs(startedAt: number, now = Date.now()): number {
  return Math.max(0, now - startedAt)
}

/** Scrapeable stderr line: `dsh-blaxel <scope> timing: <segment>=<ms>ms …` — no secrets. */
export function logTiming(scope: TimingScope, segment: string, ms: number, detail?: TimingDetail): void {
  const extra = detail === undefined ? '' : ` ${JSON.stringify(detail)}`
  process.stderr.write(`dsh-blaxel ${scope} timing: ${segment}=${ms}ms${extra}\n`)
}

/** One line on stderr so Windows / CI operators can scrape Move wall clocks without secrets. */
export function logMoveTiming(segment: MoveTimingSegment, ms: number, detail?: TimingDetail): void {
  logTiming('move', segment, ms, detail)
}

export async function timeMoveSegment<T>(segment: MoveTimingSegment, work: () => Promise<T>, detail?: TimingDetail): Promise<T> {
  const startedAt = Date.now()
  try {
    return await work()
  } finally {
    logMoveTiming(segment, elapsedMs(startedAt), detail)
  }
}

export function logAgentTiming(segment: AgentTimingSegment, ms: number, detail?: TimingDetail): void {
  logTiming('agent', segment, ms, detail)
}

export async function timeAgentSegment<T>(segment: AgentTimingSegment, work: () => Promise<T>, detail?: TimingDetail): Promise<T> {
  const startedAt = Date.now()
  try {
    return await work()
  } finally {
    logAgentTiming(segment, elapsedMs(startedAt), detail)
  }
}

/** Match scrapeable `dsh-blaxel <scope> timing:` lines (Move or Agent). */
export const TIMING_LINE_RE = /^dsh-blaxel (move|agent) timing: ([A-Za-z0-9_]+)=(\d+)ms(?: (\{.*\}))?$/

export interface ParsedTimingLine {
  scope: TimingScope
  segment: string
  ms: number
  detail?: TimingDetail
}

export function parseTimingLine(line: string): ParsedTimingLine | undefined {
  const match = TIMING_LINE_RE.exec(line.trim())
  if (match === null) return undefined
  const scope = match[1] as TimingScope
  const segment = match[2]!
  const ms = Number(match[3])
  const rawDetail = match[4]
  if (rawDetail === undefined) return { scope, segment, ms }
  try {
    return { scope, segment, ms, detail: JSON.parse(rawDetail) as TimingDetail }
  } catch {
    return { scope, segment, ms }
  }
}
