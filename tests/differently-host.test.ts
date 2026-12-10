import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CloudAgentSeed } from '../src/cloud-host/provider.js'

const bootGuest = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<{ url: string }>>(async () => ({ url: 'https://preview.example/session' })))
vi.mock('../src/cloud-host/differently-boot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cloud-host/differently-boot.js')>()
  return { ...actual, bootDifferentlyGuest: bootGuest }
})

import { DifferentlyCloudHostProvider, clearDifferentlyPreviewCache } from '../src/cloud-host/differently-adapter.js'
import { PREVIEW_PORT } from '../src/cloud-host/differently-boot.js'
import { DifferentlyClient, POOL_CREDENTIAL_REJECTED_MESSAGE } from '../src/cloud-host/differently-client.js'
import { differentlyPublicStatus, requireDifferentlyRuntime, saveDifferentlySettings } from '../src/differently-settings.js'

const KEY = 'test-project-key'
const PROJECT = 'prj_lab'
const IMAGE = 'sandbox/dsh-guobiao:bcc912c897a9daf23a718-7f1a7f4c'
const HOST_ID = `sbx_${'a'.repeat(26)}`

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function source(path: string): string {
  return readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
}

describe('Differently cloud host', () => {
  let directory = ''

  afterEach(async () => {
    clearDifferentlyPreviewCache()
    if (directory !== '') await rm(directory, { recursive: true, force: true })
    directory = ''
  })

  async function layout(settings: Record<string, unknown>, defaults?: Record<string, unknown>) {
    directory = await mkdtemp(join(tmpdir(), 'dsh-differently-'))
    const settingsPath = join(directory, 'differently.json')
    const defaultsPath = join(directory, 'defaults.json')
    const bindingsPath = join(directory, 'bindings.json')
    const archivePath = join(directory, 'workspace.tar.gz')
    await writeFile(settingsPath, `${JSON.stringify(settings)}\n`, { mode: 0o600 })
    await writeFile(defaultsPath, `${JSON.stringify(defaults ?? { image: IMAGE, memory: 4096, ttl: '30m', region: 'us-was-1' })}\n`)
    await writeFile(archivePath, Buffer.from('archive'))
    return { settingsPath, defaultsPath, bindingsPath, archivePath }
  }

  it('wires the running provider to Differently and leaves the Blaxel adapter unwired', () => {
    const index = source('../src/cloud-host/index.ts')
    expect(index).toContain("export { cloudHostProvider } from './differently-adapter.js'")
    expect(index).not.toContain("export { cloudHostProvider } from './blaxel-adapter.js'")
    for (const path of [
      '../src/cloud-host/differently-adapter.ts',
      '../src/cloud-host/differently-client.ts',
      '../src/cloud-host/differently-boot.ts',
      '../src/differently-settings.ts',
    ]) {
      expect(source(path)).not.toContain('@blaxel/core')
      expect(source(path)).not.toContain('api.blaxel.ai')
    }
  })

  it('sends the saved image on POST /v1/sandboxes and does not send the API key', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, pool: 'lab', projectId: PROJECT, cpu: 2 })
    const calls: Array<{ url: string; method: string; body: string; authorization: string }> = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : ''
      const headers = new Headers(init?.headers)
      calls.push({ url: href, method, body, authorization: headers.get('authorization') ?? '' })
      if (method === 'POST' && new URL(href).pathname === '/v1/sandboxes') {
        return jsonResponse(202, { id: HOST_ID, status: 'running', template: IMAGE })
      }
      if (method === 'PUT') return new Response(null, { status: 204 })
      if (href.endsWith('/exec')) return jsonResponse(200, { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' })
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
    })
    const provider = new DifferentlyCloudHostProvider({
      ...paths,
      fetchImpl: fetchImpl as typeof fetch,
      snapshotWorktree: async () => ({
        cwd: '/repo',
        repoRoot: '/repo',
        relativeCwd: '',
        remoteCwd: '/workspace',
        archivePath: paths.archivePath,
        tempDir: join(directory, 'snap'),
        fileCount: 1,
        skippedSensitive: 0,
        archiveBytes: 7,
      }),
    })

    const prepared = await provider.createHost('/repo')
    const create = calls.find(call => call.method === 'POST' && new URL(call.url).pathname === '/v1/sandboxes')
    expect(create).toBeDefined()
    const payload = JSON.parse(create!.body) as { projectId: string; template: string; resources: { memoryMiB: number; cpu: number }; placement: { allowedPools: string[]; regions?: string[] }; ttlSeconds: number }
    expect(payload.projectId).toBe(PROJECT)
    expect(payload.template).toBe(IMAGE)
    expect(payload.resources).toEqual({ cpu: 2, memoryMiB: 4096 })
    expect(payload.placement.allowedPools).toEqual(['lab'])
    expect(payload.placement.regions).toEqual(['us-was-1'])
    // Differently create floors short defaults (30m) to at least 2h.
    expect(payload.ttlSeconds).toBe(7200)
    expect(create!.body).not.toContain(KEY)
    expect(create!.authorization).toBe(`Bearer ${KEY}`)
    expect(prepared.workspaceRoot).toBe('/workspace')
    expect(prepared.snapshot.repoRoot).toBe('/repo')
  })

  it('sends the selected image as the create template', async () => {
    const selected = 'sandbox/custom:selected'
    const paths = await layout(
      { baseUrl: 'http://127.0.0.1:9', apiKey: KEY, pool: 'lab', projectId: PROJECT, image: selected, cpu: 2 },
      { image: IMAGE, memory: 4096, ttl: '30m', region: 'us-was-1' },
    )
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && new URL(String(url)).pathname === '/v1/sandboxes') {
        bodies.push(String(init?.body))
        return jsonResponse(202, { id: HOST_ID, status: 'running', template: selected })
      }
      if (init?.method === 'PUT') return new Response(null, { status: 204 })
      return jsonResponse(200, { exitCode: 0, stdout: `${'c'.repeat(40)}\n`, stderr: '' })
    })
    const provider = new DifferentlyCloudHostProvider({
      ...paths,
      fetchImpl: fetchImpl as typeof fetch,
      snapshotWorktree: async () => ({
        cwd: '/repo', repoRoot: '/repo', relativeCwd: '', remoteCwd: '/workspace',
        archivePath: paths.archivePath, tempDir: join(directory, 'snap'), fileCount: 1, skippedSensitive: 0, archiveBytes: 7,
      }),
    })
    await provider.createHost('/repo')
    expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({ template: selected })
    const listed = await differentlyPublicStatus(paths, {})
    expect(listed.images).toEqual([IMAGE, selected])
    expect(listed.image).toBe(selected)
    const withEnv = await differentlyPublicStatus(paths, { DSH_BLAXEL_IMAGE: IMAGE, DSH_DIFFERENTLY_IMAGE: 'sandbox/env:2' })
    expect(withEnv.images).toEqual([IMAGE, selected, 'sandbox/env:2'])
  })

  it('sends the selected blaxel pool and keeps the selected image as the template', async () => {
    const selected = 'sandbox/dsh-guobiao:selected'
    const paths = await layout(
      { baseUrl: 'http://127.0.0.1:9', apiKey: KEY, pool: 'blaxel', projectId: PROJECT, image: selected, cpu: 2 },
      { image: IMAGE, memory: 4096, ttl: '30m', region: 'us-was-1' },
    )
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && new URL(String(url)).pathname === '/v1/sandboxes') {
        bodies.push(String(init?.body))
        return jsonResponse(202, { id: HOST_ID, status: 'running', template: selected })
      }
      if (init?.method === 'PUT') return new Response(null, { status: 204 })
      return jsonResponse(200, { exitCode: 0, stdout: `${'d'.repeat(40)}\n`, stderr: '' })
    })
    const provider = new DifferentlyCloudHostProvider({
      ...paths,
      fetchImpl: fetchImpl as typeof fetch,
      snapshotWorktree: async () => ({
        cwd: '/repo', repoRoot: '/repo', relativeCwd: '', remoteCwd: '/workspace',
        archivePath: paths.archivePath, tempDir: join(directory, 'snap'), fileCount: 1, skippedSensitive: 0, archiveBytes: 7,
      }),
    })
    await provider.createHost('/repo')
    const payload = JSON.parse(bodies[0] ?? '{}') as { template: string; placement: { allowedPools: string[] } }
    expect(payload.placement.allowedPools).toEqual(['blaxel'])
    expect(payload.template).toBe(selected)
  })

  it('uses the sandbox-defaults image when Differently settings do not repeat it', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, pool: 'lab', projectId: PROJECT })
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && new URL(String(url)).pathname === '/v1/sandboxes') {
        bodies.push(String(init?.body))
        return jsonResponse(202, { id: HOST_ID, status: 'running' })
      }
      if (init?.method === 'PUT') return new Response(null, { status: 204 })
      return jsonResponse(200, { exitCode: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' })
    })
    const provider = new DifferentlyCloudHostProvider({
      ...paths,
      fetchImpl: fetchImpl as typeof fetch,
      snapshotWorktree: async () => ({
        cwd: '/repo', repoRoot: '/repo', relativeCwd: '', remoteCwd: '/workspace',
        archivePath: paths.archivePath, tempDir: join(directory, 'snap'), fileCount: 1, skippedSensitive: 0, archiveBytes: 7,
      }),
    })
    await provider.createHost('/repo')
    expect(JSON.parse(bodies[0] ?? '{}')).toMatchObject({ template: IMAGE })
  })

  it('fails closed when the project API key is missing and does not create a sandbox or a local snapshot', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', pool: 'lab', image: IMAGE })
    const fetchImpl = vi.fn(async () => jsonResponse(200, { id: HOST_ID, status: 'running' }))
    const snapshotWorktree = vi.fn(async () => {
      throw new Error('local snapshot should not run')
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch, snapshotWorktree })
    await expect(provider.createHost('/repo')).rejects.toMatchObject({
      name: 'DifferentlyConfigError',
      localFallback: false,
      message: 'Differently project API key is not configured',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(snapshotWorktree).not.toHaveBeenCalled()
  })

  it('fails closed when the project id is missing and does not create a sandbox or a local snapshot', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, pool: 'lab', image: IMAGE })
    const fetchImpl = vi.fn(async () => jsonResponse(200, { id: HOST_ID, status: 'running' }))
    const snapshotWorktree = vi.fn(async () => {
      throw new Error('local snapshot should not run')
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch, snapshotWorktree })
    await expect(provider.createHost('/repo')).rejects.toMatchObject({
      name: 'DifferentlyConfigError',
      localFallback: false,
      message: 'Differently project id is not configured',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(snapshotWorktree).not.toHaveBeenCalled()
  })

  it('does not turn a Differently error into a prepared local host', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'lab', projectId: PROJECT })
    const fetchImpl = vi.fn(async () => jsonResponse(503, { error: { code: 'provider_unavailable', message: `upstream leaked ${KEY}` } }))
    const snapshotWorktree = vi.fn(async () => ({
      cwd: '/repo', repoRoot: '/repo', relativeCwd: '', remoteCwd: '/workspace',
      archivePath: paths.archivePath, tempDir: join(directory, 'snap'), fileCount: 1, skippedSensitive: 0, archiveBytes: 7,
    }))
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch, snapshotWorktree })
    await expect(provider.createHost('/repo')).rejects.toMatchObject({ localFallback: false, status: 503 })
    await expect(provider.createHost('/repo')).rejects.toThrow('[redacted]')
    expect(String((await provider.createHost('/repo').catch(error => error instanceof Error ? error.message : ''))).includes(KEY)).toBe(false)
  })

  it('treats a missing Differently sandbox as gone', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'lab', projectId: PROJECT })
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'dsh',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'remote', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET') return jsonResponse(404, { error: { code: 'not_found', message: 'sandbox not found' } })
      if (method === 'POST' && String(url).endsWith('/ports')) return jsonResponse(200, { port: PREVIEW_PORT, url: 'https://preview.example/session' })
      return jsonResponse(500, { error: { code: 'internal', message: 'unexpected' } })
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch })
    await expect(provider.attachHost('remote-session')).resolves.toEqual({ attachment: 'missing', state: 'gone' })
  })

  it('opens preview on port 5173 inside the sandbox', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'lab', projectId: PROJECT })
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'dsh',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'remote', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    const ports: unknown[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/ports')) {
        ports.push(JSON.parse(String(init?.body)))
        return jsonResponse(200, { port: PREVIEW_PORT, url: 'https://preview.example/session' })
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch })
    const host = provider.connect('remote-session', 'missing')
    await expect(provider.openPreview(host)).resolves.toEqual({ url: 'https://preview.example/session' })
    expect(ports).toEqual([{ port: 5173 }])
  })

  it('keeps the preview credential query string on the health check', async () => {
    const previewToken = 'test-preview-token'
    const previewUrl = `https://preview.example/session?bl_preview_token=${previewToken}`
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'blaxel', projectId: PROJECT })
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'dsh',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'remote', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    const healthUrls: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const method = init?.method ?? 'GET'
      if (method === 'POST' && href.endsWith('/ports')) {
        return jsonResponse(200, { port: PREVIEW_PORT, url: previewUrl })
      }
      if (href.includes('/blaxel/api/cloud-control')) {
        healthUrls.push(href)
        const command = new Headers(init?.headers).get('x-dsh-cloud-command')
        if (command !== 'health') return jsonResponse(500, { ok: false, error: 'unexpected command' })
        const target = new URL(href)
        if (target.searchParams.get('bl_preview_token') !== previewToken) {
          return jsonResponse(401, { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Stop. No credential.' } })
        }
        return jsonResponse(200, { ok: true })
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch })
    await provider.waitReady(provider.connect('remote-session', 'missing'))
    expect(healthUrls).toHaveLength(1)
    const health = new URL(healthUrls[0] ?? '')
    expect(health.pathname).toBe('/session/blaxel/api/cloud-control')
    expect(health.searchParams.get('bl_preview_token')).toBe(previewToken)
    expect(health.search).not.toBe('')
  })

  it('boots the guest seed with the configured Blaxel workspace', async () => {
    const configured = 'tt-412404'
    const previewUrl = 'https://preview.example/session?bl_preview_token=boot-token'
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'blaxel', projectId: PROJECT })
    const blaxelConfigPath = join(directory, 'blaxel-config.yaml')
    await writeFile(blaxelConfigPath, `context:\n  workspace: ${configured}\n`)
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'stored-name',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'remote', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    const previous = process.env.BL_WORKSPACE
    delete process.env.BL_WORKSPACE
    bootGuest.mockClear()
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && String(url).endsWith('/ports')) {
        return jsonResponse(200, { port: PREVIEW_PORT, url: previewUrl })
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
    })
    try {
      const provider = new DifferentlyCloudHostProvider({ ...paths, blaxelConfigPath, fetchImpl: fetchImpl as typeof fetch })
      const requested = {
        session: { meta: { id: 'remote-session', cwd: '/workspace' }, events: [], inheritedEventCount: 0 },
        localOrigin: 'http://127.0.0.1:3080',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        workspace: 'stored-name',
      } as unknown as CloudAgentSeed
      await provider.bootAgent(provider.connect('remote-session', 'missing'), requested, {}, {})
      expect(bootGuest).toHaveBeenCalledTimes(1)
      const seed = bootGuest.mock.calls[0]?.[2] as CloudAgentSeed
      expect(seed.workspace).toBe(configured)
      expect(bootGuest.mock.calls[0]?.[7]).toBe(previewUrl)
    } finally {
      if (previous === undefined) delete process.env.BL_WORKSPACE
      else process.env.BL_WORKSPACE = previous
    }
  })

  it('saves Differently settings without returning the project API key', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dsh-differently-settings-'))
    const settingsPath = join(directory, 'differently.json')
    const saved = await saveDifferentlySettings({
      baseUrl: 'http://127.0.0.1:9',
      image: IMAGE,
      pool: 'lab',
      projectId: PROJECT,
      apiKey: KEY,
    }, { settingsPath, defaultsPath: join(directory, 'defaults.json') }, {})
    expect(saved).toEqual({ baseUrl: 'http://127.0.0.1:9', image: IMAGE, images: [IMAGE], pool: 'lab', projectId: PROJECT, cpu: 2, apiKeyConfigured: true })
    expect(JSON.stringify(saved)).not.toContain(KEY)
    const stored = JSON.parse(await readFile(settingsPath, 'utf8')) as { apiKey: string }
    expect(stored.apiKey).toBe(KEY)
    const replaced = await saveDifferentlySettings({
      baseUrl: 'http://127.0.0.1:9',
      image: IMAGE,
      pool: 'other',
      projectId: PROJECT,
    }, { settingsPath, defaultsPath: join(directory, 'defaults.json') }, {})
    expect(replaced.pool).toBe('other')
    expect(replaced.apiKeyConfigured).toBe(true)
    expect(JSON.stringify(replaced)).not.toContain(KEY)
  })

  it('floors Differently create TTL below 2h up to two hours', async () => {
    const paths = await layout(
      { baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'lab', projectId: PROJECT },
      { image: IMAGE, memory: 4096, ttl: '30m' },
    )
    const runtime = await requireDifferentlyRuntime(paths, {})
    expect(runtime.ttlSeconds).toBe(7200)
    expect(runtime.ttl).toBe('2h')
  })

  it('keeps an explicit Differently TTL at or above 2h', async () => {
    const paths = await layout(
      { baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'lab', projectId: PROJECT },
      { image: IMAGE, memory: 4096, ttl: '4h' },
    )
    const runtime = await requireDifferentlyRuntime(paths, {})
    expect(runtime.ttlSeconds).toBe(14_400)
    expect(runtime.ttl).toBe('4h')
  })

  it('wraps Differently exec in bash so pipefail does not depend on /bin/sh', async () => {
    const bodies: string[] = []
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return jsonResponse(200, { exitCode: 0, stdout: 'ok', stderr: '' })
    })
    const client = new DifferentlyClient('http://127.0.0.1:9', KEY, fetchImpl as typeof fetch)
    await client.exec(HOST_ID, 'set -o pipefail; printf hi')
    const payload = JSON.parse(bodies[0] ?? '{}') as { command: string }
    expect(payload.command.startsWith('bash -o pipefail -c ')).toBe(true)
    expect(payload.command).toContain('set -o pipefail; printf hi')
  })

  it('maps pool credential rejection to a clear non-retry action', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, {
      error: { code: 'unauthorized', message: 'blaxel: credentials were rejected; check the pool\'s credential reference' },
    }))
    const client = new DifferentlyClient('http://127.0.0.1:9', KEY, fetchImpl as typeof fetch)
    await expect(client.getSandbox(HOST_ID)).rejects.toMatchObject({
      message: POOL_CREDENTIAL_REJECTED_MESSAGE,
      localFallback: false,
    })
  })

  it('reuses one preview port while waitReady retries health', async () => {
    const previewToken = 'retry-preview-token'
    const previewUrl = `https://preview.example/session?bl_preview_token=${previewToken}`
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'blaxel', projectId: PROJECT })
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'dsh',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'remote', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    let healthAttempts = 0
    let portCalls = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const method = init?.method ?? 'GET'
      if (method === 'POST' && href.endsWith('/ports')) {
        portCalls += 1
        return jsonResponse(200, { port: PREVIEW_PORT, url: previewUrl })
      }
      if (href.includes('/blaxel/api/cloud-control')) {
        healthAttempts += 1
        if (healthAttempts < 3) return jsonResponse(503, { ok: false, error: 'starting' })
        return jsonResponse(200, { ok: true })
      }
      if (href.endsWith('/exec')) {
        return jsonResponse(200, { exitCode: 0, stdout: 'running', stderr: '' })
      }
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch })
    await provider.waitReady(provider.connect('remote-session', 'missing'))
    expect(healthAttempts).toBe(3)
    expect(portCalls).toBe(1)
  })

  it('reuses one preview port across boot, waitReady, start, and openPreview', async () => {
    const previewToken = 'shared-preview-token'
    const previewUrl = `https://preview.example/session?bl_preview_token=${previewToken}`
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'blaxel', projectId: PROJECT })
    const blaxelConfigPath = join(directory, 'blaxel-config.yaml')
    await writeFile(blaxelConfigPath, 'context:\n  workspace: tt-412404\n')
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'dsh',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'preparing', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    let portCalls = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const method = init?.method ?? 'GET'
      if (method === 'POST' && href.endsWith('/ports')) {
        portCalls += 1
        return jsonResponse(200, { port: PREVIEW_PORT, url: previewUrl })
      }
      if (href.includes('/blaxel/api/cloud-control')) return jsonResponse(200, { ok: true })
      return jsonResponse(404, { error: { code: 'not_found', message: 'missing' } })
    })
    const previous = process.env.BL_WORKSPACE
    delete process.env.BL_WORKSPACE
    bootGuest.mockClear()
    try {
      const provider = new DifferentlyCloudHostProvider({ ...paths, blaxelConfigPath, fetchImpl: fetchImpl as typeof fetch })
      const host = provider.connect('remote-session', 'missing')
      const requested = {
        session: { meta: { id: 'remote-session', cwd: '/workspace' }, events: [], inheritedEventCount: 0 },
        localOrigin: 'http://127.0.0.1:3080',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        workspace: 'dsh',
      } as unknown as CloudAgentSeed
      await provider.bootAgent(host, requested, {}, {})
      await provider.waitReady(host)
      await provider.startAgent(host)
      await expect(provider.openPreview(host)).resolves.toEqual({ url: previewUrl })
      expect(portCalls).toBe(1)
      expect(bootGuest.mock.calls[0]?.[7]).toBe(previewUrl)
    } finally {
      if (previous === undefined) delete process.env.BL_WORKSPACE
      else process.env.BL_WORKSPACE = previous
    }
  })

  it('does not keep polling waitReady after pool credentials are rejected', async () => {
    const paths = await layout({ baseUrl: 'http://127.0.0.1:9', apiKey: KEY, image: IMAGE, pool: 'blaxel', projectId: PROJECT })
    await writeFile(paths.bindingsPath, JSON.stringify({
      version: 1,
      bindings: [{
        sessionId: 'remote-session',
        sandboxName: HOST_ID.replaceAll('_', '-'),
        hostId: HOST_ID,
        cwd: '/workspace',
        workspaceRoot: '/workspace',
        sourceRoot: '/repo',
        startedAt: 1,
        workspace: 'dsh',
        environment: 'production',
        provenance: { repoRoot: '/repo', cwd: '/repo', remoteCwd: '/workspace', fileCount: 1, skippedSensitive: 0, archiveBytes: 7 },
        cloud: {
          phase: 'remote', controlToken: 'c'.repeat(64), initialSeq: 0, initialHash: 'd'.repeat(64),
          localOrigin: 'http://127.0.0.1:3080', continueTask: false,
        },
      }],
    }))
    let portCalls = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && String(url).endsWith('/ports')) {
        portCalls += 1
        return jsonResponse(401, {
          error: { code: 'unauthorized', message: 'blaxel: credentials were rejected; check the pool\'s credential reference' },
        })
      }
      return jsonResponse(500, { error: { code: 'internal', message: 'unexpected' } })
    })
    const provider = new DifferentlyCloudHostProvider({ ...paths, fetchImpl: fetchImpl as typeof fetch })
    await expect(provider.waitReady(provider.connect('remote-session', 'missing'))).rejects.toThrow(POOL_CREDENTIAL_REJECTED_MESSAGE)
    expect(portCalls).toBe(1)
  })
})
