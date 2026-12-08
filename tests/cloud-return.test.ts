import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionInspection } from '@deepseek-ai/dsh-session-persistence'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { sessionPrefixHash } from '../src/cloud/session-transfer.js'
import { SandboxBindingStore } from '../src/session-runtime/binding-store.js'

const calls = vi.hoisted(() => ({ apply: vi.fn() }))
vi.mock('../src/cloud/bootstrap.js', () => ({ cloudRequest: vi.fn(), bootCloudHost: vi.fn(), waitForCloudHost: vi.fn() }))
vi.mock('../src/web/local-sync.js', () => ({ applySandboxPatch: calls.apply }))
import BlaxelCloudHandoff from '../src/cloud.js'

const directories: string[] = []
const patchText = 'patch'
afterEach(async () => { vi.resetAllMocks(); vi.unstubAllEnvs(); await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true }))) })

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function fixture() {
  const path = await mkdtemp(join(tmpdir(), 'dsh-return-test-')); directories.push(path)
  const bindingsPath = join(path, 'bindings.json')
  vi.stubEnv('DSH_BLAXEL_BINDINGS_PATH', bindingsPath)
  const local = Session.create(SessionId('return-session'))
  local.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Original request' }] }), { surfaceOp: 'append' })
  const initial = local.snapshotEvents()
  const remote = Session.fromRestore(local.id, structuredClone(initial), structuredClone(local.header), local.inheritedEventCount)
  remote.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Cloud result' }] }), { surfaceOp: 'append' })
  const frozen = { session: { meta: remote.header, events: remote.snapshotEvents(), inheritedEventCount: remote.inheritedEventCount }, related: [] as SessionInspection[], images: [], continueTask: false }
  calls.apply.mockResolvedValue(undefined)
  const http = { commands: [] as string[], deletes: 0, failNext: '' as '' | 'fetch' | 'delete', failMessage: '' }
  const fetchImpl: typeof fetch = async (input, init) => {
    if (http.failNext === 'fetch') {
      http.failNext = ''
      throw new Error(http.failMessage)
    }
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (method === 'DELETE') {
      http.deletes += 1
      if (http.failNext === 'delete') {
        http.failNext = ''
        return jsonResponse(503, { error: { code: 'provider_unavailable', message: http.failMessage } })
      }
      return new Response(null, { status: 204 })
    }
    if (method === 'POST' && url.endsWith('/ports')) return jsonResponse(200, { port: 5173, url: 'https://preview.example/s' })
    if (url.includes('/blaxel/api/cloud-control')) {
      const command = new Headers(init?.headers).get('x-dsh-cloud-command') ?? ''
      http.commands.push(command)
      if (command === 'freeze') return jsonResponse(200, { ok: true, ...frozen })
      return jsonResponse(200, { ok: true })
    }
    if (url.endsWith('/exec')) {
      const body = JSON.parse(String(init?.body)) as { command?: string }
      const stdout = body.command?.includes('diff --binary')
        ? Buffer.from(patchText).toString('base64')
        : `\n0\n 1 file changed, 1 insertion(+)\n`
      return jsonResponse(200, { exitCode: 0, stdout, stderr: '' })
    }
    return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
  }
  await writeFile(join(path, 'differently.json'), `${JSON.stringify({
    baseUrl: 'http://127.0.0.1:9', image: 'sandbox/dsh-guobiao:test', pool: 'lab', projectId: 'prj_lab', apiKey: 'test-project-key', cpu: 2,
  })}\n`)
  new SandboxBindingStore(bindingsPath).save({
    sessionId: local.id,
    sandboxName: 'test-only',
    hostId: 'sbx_returntest',
    baselineCommit: 'b'.repeat(40),
    cwd: '/workspace',
    workspaceRoot: '/workspace',
    sourceRoot: path,
    startedAt: Date.now(),
    workspace: 'dsh',
    environment: 'production',
    provenance: { repoRoot: path, cwd: path, remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 1 },
    cloud: {
      phase: 'remote',
      initialSeq: initial.length,
      initialHash: sessionPrefixHash(initial),
      controlToken: 'ab'.repeat(32),
      localOrigin: 'http://127.0.0.1:3080',
      continueTask: false,
    },
  })
  const agent = { id: local.id, session: local, runMaintenance: async () => undefined }
  const flush = vi.fn(async () => true)
  const stored = new Map<string, SessionInspection>([[local.id, { meta: local.header, events: [...initial], inheritedEventCount: local.inheritedEventCount }]])
  const append = vi.fn(async (id: string, events: SessionInspection['events']) => { const saved = stored.get(id)!; stored.set(id, { ...saved, events: [...saved.events, ...events] }) })
  const ctx = {
    emit: vi.fn(),
    agents: { get: (): typeof agent | undefined => agent },
    sessionController: { list: async () => ({ items: [...stored.keys()].map(sessionId => ({ sessionId, running: false })) }), resolveAgent: vi.fn(async () => ({ agent })) },
    sessions: { flush, get: (): Session | undefined => undefined },
    sessionPersistence: {
      list: async () => [...stored.values()].map(item => item.meta),
      inspect: async (id: string) => structuredClone(stored.get(id)!),
      create: async (meta: SessionInspection['meta'], inheritedEventCount: SessionInspection['inheritedEventCount']) => { stored.set(meta.id, { meta, inheritedEventCount, events: [] }) },
      append,
    },
    attachments: {},
    differently: {
      settingsPath: join(path, 'differently.json'),
      defaultsPath: join(path, 'defaults.json'),
      bindingsPath,
      fetchImpl,
    },
  }
  const service = Object.create(BlaxelCloudHandoff.prototype)
  Object.defineProperty(service, 'ctx', { value: ctx })
  Object.assign(service, { holds: new Map(), moving: new Set(), returning: new Set(), drafts: { save: vi.fn() } })
  const phase = () => new SandboxBindingStore(bindingsPath).get(local.id)?.cloud?.phase
  return { service: service as BlaxelCloudHandoff, local, frozen, flush, http, phase, ctx, stored, append, hash: createHash('sha256').update(patchText).digest('hex') }
}

describe('cloud return recovery', () => {
  it('finishes a cold partial child import without resuming or duplicating the local root', async () => {
    const f = await fixture()
    f.ctx.agents.get = () => undefined
    const child = Session.create(SessionId('cloud-child'), undefined, { ...f.local.header, id: SessionId('cloud-child'), parentSession: f.local.id, cwd: '/workspace' })
    for (const text of ['Child review', 'Child result']) child.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
    const remote = { meta: child.header, inheritedEventCount: child.inheritedEventCount, events: child.snapshotEvents() }
    f.frozen.related.push(remote)
    f.stored.set(child.id, { ...remote, events: remote.events.slice(0, 1) })
    await f.service.returnLocal(f.local.id, f.hash)
    expect(f.stored.get(child.id)?.events).toEqual(remote.events)
    expect(f.stored.get(f.local.id)?.events).toEqual(f.frozen.session.events)
    expect(f.ctx.sessionController.resolveAgent).not.toHaveBeenCalled()
    expect(f.ctx.emit).toHaveBeenCalledWith('api-session/added', { sessionId: child.id, running: false })
    expect(f.http.deletes).toBe(1)
  })
  it('recovers a receipt after replacing all in-memory return state', async () => {
    const f = await fixture()
    f.http.failNext = 'delete'
    f.http.failMessage = 'cleanup interrupted'
    await expect(f.service.returnLocal(f.local.id, f.hash)).rejects.toThrow('cleanup interrupted')
    const restarted = Object.create(BlaxelCloudHandoff.prototype)
    Object.defineProperty(restarted, 'ctx', { value: f.ctx })
    Object.assign(restarted, { holds: new Map(), moving: new Set(), returning: new Set() })
    await restarted.returnLocal(f.local.id, f.hash)
    expect(calls.apply).toHaveBeenCalledOnce()
    expect(f.http.commands).toEqual(['freeze'])
    expect(f.local.snapshotEvents()).toEqual(f.frozen.session.events)
  })
  it('allows retry when retrieving the sandbox fails before freezing', async () => {
    const f = await fixture()
    f.http.failNext = 'fetch'
    f.http.failMessage = 'temporary connection failure'
    await expect(f.service.returnLocal(f.local.id, f.hash)).rejects.toThrow('temporary connection failure')
    await expect(f.service.returnLocal(f.local.id, f.hash)).resolves.toHaveProperty('importedEvents', 2)
  })
  it('retries cleanup from a durable receipt without importing or applying twice', async () => {
    const f = await fixture()
    f.http.failNext = 'delete'
    f.http.failMessage = 'provider temporarily unavailable'
    await expect(f.service.returnLocal(f.local.id, f.hash)).rejects.toThrow('provider temporarily unavailable')
    expect(f.local.snapshotEvents()).toEqual(f.frozen.session.events)
    const result = await f.service.returnLocal(f.local.id, f.hash)
    expect(result.importedEvents).toBe(2)
    expect(calls.apply).toHaveBeenCalledTimes(1)
    expect(f.http.commands).toEqual(['freeze'])
    expect(f.http.deletes).toBe(2)
  })
  it('retries a failed transcript flush and keeps cloud ownership until everything is durable', async () => {
    const f = await fixture()
    f.flush.mockRejectedValueOnce(new Error('temporary storage failure'))
    await expect(f.service.returnLocal(f.local.id, f.hash)).rejects.toThrow('temporary storage failure')
    expect(f.http.deletes).toBe(0)
    expect(f.http.commands.every(command => command === 'freeze')).toBe(true)
    await f.service.returnLocal(f.local.id, f.hash)
    expect(f.local.snapshotEvents()).toEqual(f.frozen.session.events)
    expect(f.http.deletes).toBe(1)
  })
  it('releases a conflicting return without changing local history or deleting cloud work', async () => {
    const f = await fixture()
    const before = f.local.snapshotEvents()
    calls.apply.mockRejectedValueOnce(new Error('Local files changed'))
    await expect(f.service.returnLocal(f.local.id, f.hash)).rejects.toThrow('Local files changed')
    expect(f.local.snapshotEvents()).toEqual(before)
    expect(f.http.deletes).toBe(0)
    expect(f.http.commands.at(-1)).toBe('release')
    expect(f.phase()).toBe('remote')
  })
})
