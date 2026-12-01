import { describe, expect, it } from 'vitest'
import {
  preparingStuckHint,
  preparingStuckMessage,
  PREPARING_STUCK_HINT_MS,
  sandboxStatusDeployed,
  sandboxStatusFailed,
  sandboxStatusNeedsWait,
} from '../src/runtime/sandbox-ready.js'
import { elapsedMs, logAgentTiming, logMoveTiming, parseTimingLine } from '../src/shared/wall-clock.js'

describe('preparing stuck policy', () => {
  it('treats deploying and preparing as wait states', () => {
    expect(sandboxStatusNeedsWait('DEPLOYING')).toBe(true)
    expect(sandboxStatusNeedsWait('preparing')).toBe(true)
    expect(sandboxStatusNeedsWait(undefined)).toBe(false)
    expect(sandboxStatusNeedsWait('DEPLOYED')).toBe(false)
  })

  it('recognizes deployed and failed statuses', () => {
    expect(sandboxStatusDeployed('DEPLOYED')).toBe(true)
    expect(sandboxStatusDeployed('ready')).toBe(true)
    expect(sandboxStatusFailed('FAILED')).toBe(true)
    expect(sandboxStatusFailed('DEPLOYING')).toBe(false)
  })

  it('explains delete-and-retry with the same session id', () => {
    expect(preparingStuckMessage('create', 120_000)).toMatch(/deleted/i)
    expect(preparingStuckMessage('boot', 360_000)).toMatch(/same session id/i)
  })

  it('hints only after the stuck threshold', () => {
    expect(preparingStuckHint(PREPARING_STUCK_HINT_MS - 1)).toBeUndefined()
    expect(preparingStuckHint(PREPARING_STUCK_HINT_MS)).toMatch(/preparing/i)
  })
})

describe('move timing logs', () => {
  it('formats non-negative elapsed milliseconds', () => {
    expect(elapsedMs(1_000, 1_250)).toBe(250)
    expect(elapsedMs(2_000, 1_000)).toBe(0)
  })

  it('writes scrapeable segment lines without secrets', () => {
    const lines: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      logMoveTiming('snapshot', 612, { files: 6 })
      logMoveTiming('npm_plugin', 0, { skipped: true, mode: 'reused' })
      logAgentTiming('llm', 10, { model: 'deepseek-v4-flash' })
    } finally {
      process.stderr.write = original
    }
    const text = lines.join('')
    expect(text).toMatch(/dsh-blaxel move timing: snapshot=612ms/)
    expect(text).toMatch(/dsh-blaxel move timing: npm_plugin=0ms.*"skipped":true/)
    expect(text).toMatch(/dsh-blaxel agent timing: llm=10ms/)
    expect(parseTimingLine(lines[0]!.trim())?.segment).toBe('snapshot')
    expect(text).not.toMatch(/token|Bearer|BL_API/i)
  })
})
