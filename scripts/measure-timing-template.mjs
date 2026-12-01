#!/usr/bin/env node
/**
 * Offline measurement helper for seq-4 / P1.4 (no Blaxel connection required).
 *
 * Usage:
 *   # Summarize scrapeable timing lines from a log file or stdin
 *   node scripts/measure-timing-template.mjs summarize path/to/stderr.log
 *   dsh-blaxel web 2>move.err; node scripts/measure-timing-template.mjs summarize move.err
 *
 *   # Print empty JSON templates for flash LLM/tools + TTL-gone + large-sample runs
 *   node scripts/measure-timing-template.mjs templates
 *
 * Lines matched: `dsh-blaxel (move|agent) timing: <segment>=<ms>ms …`
 */
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const TIMING_LINE_RE = /^dsh-blaxel (move|agent) timing: ([A-Za-z0-9_]+)=(\d+)ms(?: (\{.*\}))?$/

function parseLine(line) {
  const match = TIMING_LINE_RE.exec(line.trim())
  if (match === null) return undefined
  let detail
  if (match[4] !== undefined) {
    try { detail = JSON.parse(match[4]) } catch { detail = undefined }
  }
  return { scope: match[1], segment: match[2], ms: Number(match[3]), detail }
}

function summarize(lines) {
  const entries = []
  for (const line of lines) {
    const parsed = parseLine(line)
    if (parsed !== undefined) entries.push(parsed)
  }
  const byScope = { move: {}, agent: {} }
  for (const entry of entries) {
    const bucket = byScope[entry.scope]
    if (bucket[entry.segment] === undefined) bucket[entry.segment] = []
    bucket[entry.segment].push(entry.ms)
  }
  const stats = (values) => {
    if (values.length === 0) return undefined
    const sorted = [...values].sort((a, b) => a - b)
    const sum = sorted.reduce((a, b) => a + b, 0)
    return {
      n: sorted.length,
      min_ms: sorted[0],
      max_ms: sorted[sorted.length - 1],
      mean_ms: Math.round(sum / sorted.length),
      p50_ms: sorted[Math.floor((sorted.length - 1) / 2)],
    }
  }
  const move = Object.fromEntries(Object.entries(byScope.move).map(([k, v]) => [k, stats(v)]))
  const agent = Object.fromEntries(Object.entries(byScope.agent).map(([k, v]) => [k, stats(v)]))
  return {
    generatedAt: new Date().toISOString(),
    entryCount: entries.length,
    move,
    agent,
    /** Flash split: prefer turn_* rollups when present; else sum per-call llm/tools. */
    flashSplit: {
      turn_llm: agent.turn_llm,
      turn_tools: agent.turn_tools,
      turn_total: agent.turn_total,
      llm_calls: agent.llm,
      tools_calls: agent.tools,
    },
  }
}

function templates() {
  return {
    flash_agent_p14: {
      model: 'deepseek-v4-flash',
      reasoningEffort: 'low',
      prompt: 'Read README → run npm test → write REAL-CASE-AGENT.txt evidence → read it back',
      columns: {
        model_wall_ms: null,
        tools_wall_ms: null,
        handoff_move_total_ms: null,
        review_move_back_ms: null,
      },
      scrape: 'dsh-blaxel agent timing: (llm|tools|turn_*) and dsh-blaxel move timing: move_total',
      note: 'Fill from stderr after a Connected flash run; this template never calls Blaxel.',
    },
    ttl_gone: {
      setup: 'Short TTL sandbox or external delete to simulate gone',
      steps: [
        'Move → note sandbox name',
        'Wait TTL / delete sandbox externally',
        'Reconnect → expect 409 gone → recreate with current local',
        'Continue locally → binding cleared',
      ],
      evidence: {
        reconnect_http: null,
        recreate_ok: null,
        continue_locally_bindings: null,
      },
      note: 'Optional local checklist; no API calls from this script.',
    },
    large_sample_move: {
      workspace_hint: 'medium/large Git tree (P1.2)',
      samples: [],
      fields_per_sample: [
        'label',
        'archive_bytes',
        'file_count',
        'snapshot_ms',
        'sandbox_ready_ms',
        'npm_ci_ms',
        'npm_plugin_ms',
        'dsh_web_listen_ms',
        'dsh_web_health_ms',
        'move_total_ms',
        'client_wall_ms',
      ],
      note: 'Append N cold/hot rows from move timing lines; Host billing still separate (GB·s matrix).',
    },
  }
}

async function readLines(path) {
  if (path === undefined || path === '-') {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    const lines = []
    for await (const line of rl) lines.push(line)
    return lines
  }
  return readFileSync(path, 'utf8').split(/\r?\n/)
}

const [command = 'templates', path] = process.argv.slice(2)

if (command === 'templates') {
  process.stdout.write(`${JSON.stringify(templates(), null, 2)}\n`)
} else if (command === 'summarize') {
  const lines = await readLines(path)
  process.stdout.write(`${JSON.stringify(summarize(lines), null, 2)}\n`)
} else {
  process.stderr.write(`Usage: node scripts/measure-timing-template.mjs <templates|summarize> [logfile|-]\n`)
  process.exitCode = 1
}
