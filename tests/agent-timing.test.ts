import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest, markAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  installAgentTimingHooks,
  shouldTimeAgentLlm,
  type AgentTimingSink,
} from '../src/shared/agent-timing.js'
import {
  elapsedMs,
  logAgentTiming,
  logMoveTiming,
  parseTimingLine,
  type TimingDetail,
} from '../src/shared/wall-clock.js'

function captureStderr(run: () => void): string[] {
  const lines: string[] = []
  const original = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  }) as typeof process.stderr.write
  try {
    run()
  } finally {
    process.stderr.write = original
  }
  return lines
}

describe('timing log structure', () => {
  it('keeps Move lines scrapeable and adds parallel agent lines', () => {
    const lines = captureStderr(() => {
      logMoveTiming('snapshot', 612, { files: 6 })
      logAgentTiming('llm', 24_000, { provider: 'deepseek-official', model: 'deepseek-v4-flash', turn: 1 })
      logAgentTiming('tools', 700, { name: 'bash', turn: 1 })
      logAgentTiming('turn_total', 24_700, { sessionId: 'session-x', turn: 1, llmCalls: 1, toolCalls: 4 })
    })
    const text = lines.join('')
    expect(text).toMatch(/dsh-blaxel move timing: snapshot=612ms/)
    expect(text).toMatch(/dsh-blaxel agent timing: llm=24000ms.*"model":"deepseek-v4-flash"/)
    expect(text).toMatch(/dsh-blaxel agent timing: tools=700ms.*"name":"bash"/)
    expect(text).toMatch(/dsh-blaxel agent timing: turn_total=24700ms/)
    expect(text).not.toMatch(/token|Bearer|apiKey|BL_API/i)
  })

  it('parses Move and Agent timing lines', () => {
    expect(parseTimingLine('dsh-blaxel move timing: npm_ci=23109ms {"reused":false}')).toEqual({
      scope: 'move',
      segment: 'npm_ci',
      ms: 23109,
      detail: { reused: false },
    })
    expect(parseTimingLine('dsh-blaxel agent timing: llm=100ms {"turn":2}')).toEqual({
      scope: 'agent',
      segment: 'llm',
      ms: 100,
      detail: { turn: 2 },
    })
    expect(parseTimingLine('noise')).toBeUndefined()
    expect(elapsedMs(1_000, 1_100)).toBe(100)
  })
})

describe('shouldTimeAgentLlm', () => {
  const openTurn = new Map([['session-measure', 1]])

  it('accepts loop-marked conversation requests', () => {
    const loopRequest = markAgentLoopRequest({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      messages: [],
      sessionId: 'session-measure' as GenerateOptions['sessionId'],
    })
    expect(isAgentLoopRequest(loopRequest)).toBe(true)
    expect(shouldTimeAgentLlm(loopRequest, openTurn)).toBe(true)
  })

  it('accepts unmarked requests that still belong to an open agent turn', () => {
    // Field failure mode: WeakSet mark lost, but pre-step already opened the turn.
    const unmarked: GenerateOptions = {
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      messages: [],
      sessionId: 'session-measure' as GenerateOptions['sessionId'],
    }
    expect(isAgentLoopRequest(unmarked)).toBe(false)
    expect(shouldTimeAgentLlm(unmarked, openTurn)).toBe(true)
  })

  it('skips compaction / session-title even during an open turn', () => {
    for (const purpose of ['compaction', 'session-title'] as const) {
      const aux: GenerateOptions = {
        provider: 'deepseek-official',
        model: 'deepseek-v4-flash',
        messages: [],
        sessionId: 'session-measure' as GenerateOptions['sessionId'],
        purpose,
      }
      expect(shouldTimeAgentLlm(aux, openTurn)).toBe(false)
      expect(shouldTimeAgentLlm(markAgentLoopRequest({ ...aux }), openTurn)).toBe(false)
    }
  })

  it('skips hand-built one-shots with no open turn', () => {
    expect(shouldTimeAgentLlm({ provider: 'x', model: 'y', messages: [] }, openTurn)).toBe(false)
    expect(shouldTimeAgentLlm({
      provider: 'x',
      model: 'y',
      messages: [],
      sessionId: 'other-session' as GenerateOptions['sessionId'],
    }, openTurn)).toBe(false)
  })
})

describe('installAgentTimingHooks', () => {
  type Listener = (...args: never[]) => unknown

  function installCapture(sink: AgentTimingSink) {
    const listeners = new Map<string, Listener[]>()
    const fakeCtx = {
      on(name: string, callback: Listener) {
        const list = listeners.get(name) ?? []
        list.push(callback)
        listeners.set(name, list)
        return () => {
          const next = (listeners.get(name) ?? []).filter(item => item !== callback)
          listeners.set(name, next)
        }
      },
    }
    installAgentTimingHooks(fakeCtx as unknown as Context, { sink })
    return listeners
  }

  async function* chunks(): AsyncGenerator<StreamChunk> {
    await new Promise(resolve => setTimeout(resolve, 5))
    yield { type: 'text-delta', index: 0, text: 'hi' }
  }

  it('wraps llm stream and tool execute without secrets in details', async () => {
    const recorded: Array<{ segment: string; ms: number; detail?: TimingDetail }> = []
    const sink: AgentTimingSink = {
      log(segment, ms, detail) {
        recorded.push({ segment, ms, detail })
      },
    }
    const listeners = installCapture(sink)

    // Open turn 1 for session-measure
    const pre = listeners.get('agent/pre-step')![0]! as (
      payload: { agent: { id: string }; turn: number },
      next: () => Promise<{ kind: string }>,
    ) => Promise<{ kind: string }>
    await pre({ agent: { id: 'session-measure' }, turn: 1 }, async () => ({ kind: 'continue' }))

    const llm = listeners.get('llm/stream')![0]! as (
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>,
    ) => AsyncIterable<StreamChunk>

    const loopRequest = markAgentLoopRequest({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      messages: [],
      sessionId: 'session-measure' as GenerateOptions['sessionId'],
    })
    expect(isAgentLoopRequest(loopRequest)).toBe(true)

    const timed = llm(loopRequest, chunks)
    const collected: StreamChunk[] = []
    for await (const chunk of timed) collected.push(chunk)
    expect(collected).toHaveLength(1)

    // Non-loop request without open-turn session is not timed
    const passthrough = llm({ provider: 'x', model: 'y', messages: [] }, chunks)
    for await (const _ of passthrough) { /* drain */ }

    const tools = listeners.get('tools/execute')![0]! as (
      exec: { name: string; agent?: { id: string } },
      next: () => Promise<{ ok: boolean }>,
    ) => Promise<{ ok: boolean }>

    await tools({ name: 'bash', agent: { id: 'session-measure' } }, async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      return { ok: true }
    })
    // Tool without agent is ignored
    await tools({ name: 'bash' }, async () => ({ ok: true }))

    const turnStop = listeners.get('agent/turn-stopping')![0]! as (
      payload: { agent: { id: string }; turn: number },
    ) => void
    turnStop({ agent: { id: 'session-measure' }, turn: 1 })

    const llmLine = recorded.find(item => item.segment === 'llm')
    const toolsLine = recorded.find(item => item.segment === 'tools')
    const turnTotal = recorded.find(item => item.segment === 'turn_total')
    expect(llmLine?.ms).toBeGreaterThanOrEqual(5)
    expect(llmLine?.detail).toMatchObject({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      sessionId: 'session-measure',
      turn: 1,
    })
    expect(toolsLine?.ms).toBeGreaterThanOrEqual(5)
    expect(toolsLine?.detail).toMatchObject({ name: 'bash', sessionId: 'session-measure', turn: 1 })
    expect(turnTotal?.detail).toMatchObject({
      sessionId: 'session-measure',
      turn: 1,
      llmCalls: 1,
      toolCalls: 1,
    })
    expect(JSON.stringify(recorded)).not.toMatch(/token|Bearer|apiKey|BL_API|arguments/i)
    // Only one llm line (hand-built skipped) and one tools line (no-agent skipped)
    expect(recorded.filter(item => item.segment === 'llm')).toHaveLength(1)
    expect(recorded.filter(item => item.segment === 'tools')).toHaveLength(1)
  })

  it('times unmarked open-turn llm streams so turn_llm is non-zero', async () => {
    const recorded: Array<{ segment: string; ms: number; detail?: TimingDetail }> = []
    const listeners = installCapture({
      log(segment, ms, detail) {
        recorded.push({ segment, ms, detail })
      },
    })

    const pre = listeners.get('agent/pre-step')![0]! as (
      payload: { agent: { id: string }; turn: number },
      next: () => Promise<{ kind: string }>,
    ) => Promise<{ kind: string }>
    await pre({ agent: { id: 'session-field' }, turn: 1 }, async () => ({ kind: 'continue' }))

    const llm = listeners.get('llm/stream')![0]! as (
      options: GenerateOptions,
      next: () => AsyncIterable<StreamChunk>,
    ) => AsyncIterable<StreamChunk>

    // Clone-shaped envelope: same fields as a loop request, but no WeakSet mark.
    const unmarked: GenerateOptions = {
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      messages: [],
      sessionId: 'session-field' as GenerateOptions['sessionId'],
    }
    expect(isAgentLoopRequest(unmarked)).toBe(false)

    for await (const _ of llm(unmarked, chunks)) { /* drain */ }

    // Compaction during the same turn must stay out of llm stats.
    for await (const _ of llm({ ...unmarked, purpose: 'compaction' }, chunks)) { /* drain */ }

    const turnStop = listeners.get('agent/turn-stopping')![0]! as (
      payload: { agent: { id: string }; turn: number },
    ) => void
    turnStop({ agent: { id: 'session-field' }, turn: 1 })

    const llmLines = recorded.filter(item => item.segment === 'llm')
    const turnLlm = recorded.find(item => item.segment === 'turn_llm')
    expect(llmLines).toHaveLength(1)
    expect(llmLines[0]!.ms).toBeGreaterThan(0)
    expect(turnLlm?.ms).toBeGreaterThan(0)
    expect(turnLlm?.detail).toMatchObject({ sessionId: 'session-field', turn: 1, llmCalls: 1 })
  })
})
