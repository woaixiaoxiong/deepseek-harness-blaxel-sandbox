/**
 * Reusable Agent wall-clock hooks: split model (`llm`) vs tool (`tools`) time
 * onto the same scrapeable timing log shape as Move segments (P1.4).
 *
 * Pure Cordis / DSH events — no Blaxel imports (keeps Core free of Host SDK).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools' // augment cordis Events with tools/*
import type {} from '@deepseek-ai/dsh-agent' // augment cordis Events with agent/*
import type {} from '@deepseek-ai/dsh-llm' // augment cordis Events with llm/stream
import { elapsedMs, logAgentTiming, type TimingDetail } from './wall-clock.js'

export interface AgentTimingSink {
  log(segment: 'llm' | 'tools' | 'turn_llm' | 'turn_tools' | 'turn_total', ms: number, detail?: TimingDetail): void
}

export interface AgentTimingHookOptions {
  /** Override stderr logging (tests / local collectors). */
  sink?: AgentTimingSink
  /** When false, skip turn rollup lines (default true). */
  turnTotals?: boolean
  /** Optional filter: return false to ignore an agent (e.g. children). */
  includeAgent?: (agentId: string) => boolean
}

interface TurnBucket {
  turn: number
  llmMs: number
  toolsMs: number
  llmCalls: number
  toolCalls: number
}

const defaultSink: AgentTimingSink = {
  log(segment, ms, detail) {
    logAgentTiming(segment, ms, detail)
  },
}

function safeDetail(parts: TimingDetail): TimingDetail {
  // Never forward message bodies, tool args, tokens, or credentials.
  return parts
}

async function* timedStream(
  stream: AsyncIterable<StreamChunk>,
  onDone: (ms: number) => void,
): AsyncGenerator<StreamChunk> {
  const startedAt = Date.now()
  try {
    yield* stream
  } finally {
    onDone(elapsedMs(startedAt))
  }
}

/**
 * Install llm/stream + tools/execute (+ optional turn rollup) hooks on a Cordis context.
 * Returns a disposer (also unbound automatically with the fiber via ctx.on).
 */
export function installAgentTimingHooks(ctx: Context, options: AgentTimingHookOptions = {}): () => void {
  const sink = options.sink ?? defaultSink
  const turnTotals = options.turnTotals !== false
  const includeAgent = options.includeAgent ?? (() => true)
  const turns = new Map<string, TurnBucket>()

  const bump = (agentId: string, turn: number, kind: 'llm' | 'tools', ms: number): void => {
    if (!turnTotals) return
    const key = agentId
    let bucket = turns.get(key)
    if (bucket === undefined || bucket.turn !== turn) {
      bucket = { turn, llmMs: 0, toolsMs: 0, llmCalls: 0, toolCalls: 0 }
      turns.set(key, bucket)
    }
    if (kind === 'llm') {
      bucket.llmMs += ms
      bucket.llmCalls += 1
    } else {
      bucket.toolsMs += ms
      bucket.toolCalls += 1
    }
  }

  // Track the open turn number per agent so llm/stream (no turn in payload) can roll up.
  const openTurn = new Map<string, number>()

  const disposePreStep = ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    if (includeAgent(agent.id)) openTurn.set(agent.id, turn)
    return await next()
  })

  const disposeLlm = ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
    // Only agent-loop conversation calls; skip compaction / title / hand-built one-shots.
    if (!isAgentLoopRequest(options) || options.purpose !== undefined) return next()
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : undefined
    if (sessionId !== undefined && !includeAgent(sessionId)) return next()
    const turn = sessionId === undefined ? undefined : openTurn.get(sessionId)
    return timedStream(next(), (ms) => {
      const detail = safeDetail({
        provider: options.provider,
        model: options.model,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(turn === undefined ? {} : { turn }),
      })
      sink.log('llm', ms, detail)
      if (sessionId !== undefined && turn !== undefined) bump(sessionId, turn, 'llm', ms)
    })
  })

  const disposeTools = ctx.on('tools/execute', async (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => {
    const agent = exec.agent as Agent | undefined
    if (agent === undefined || !includeAgent(agent.id)) return await next()
    const startedAt = Date.now()
    try {
      return await next()
    } finally {
      const ms = elapsedMs(startedAt)
      const turn = openTurn.get(agent.id)
      sink.log('tools', ms, safeDetail({
        name: exec.name,
        sessionId: agent.id,
        ...(turn === undefined ? {} : { turn }),
      }))
      if (turn !== undefined) bump(agent.id, turn, 'tools', ms)
    }
  })

  const disposeTurn = turnTotals
    ? ctx.on('agent/turn-stopping', ({ agent, turn }) => {
      if (!includeAgent(agent.id)) return
      const bucket = turns.get(agent.id)
      if (bucket === undefined || bucket.turn !== turn) return
      turns.delete(agent.id)
      const detail = safeDetail({
        sessionId: agent.id,
        turn,
        llmCalls: bucket.llmCalls,
        toolCalls: bucket.toolCalls,
      })
      sink.log('turn_llm', bucket.llmMs, detail)
      sink.log('turn_tools', bucket.toolsMs, detail)
      sink.log('turn_total', bucket.llmMs + bucket.toolsMs, detail)
    })
    : () => undefined

  return () => {
    disposePreStep()
    disposeLlm()
    disposeTools()
    disposeTurn()
    turns.clear()
    openTurn.clear()
  }
}
