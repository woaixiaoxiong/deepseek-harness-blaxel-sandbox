import { redactSecret } from '../differently-settings.js'
import { shellQuote } from '../shared/shell.js'

export interface DifferentlySandbox {
  id: string
  status: string
  statusReason?: string
  template?: string
}

export interface DifferentlyExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export class DifferentlyApiError extends Error {
  readonly localFallback = false

  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'DifferentlyApiError'
  }
}

export const SANDBOX_GONE_MESSAGE = 'The sandbox no longer exists.'

/** Clear action when Differently/Blaxel pool credentials are rejected. Fail-closed; do not retry blindly. */
export const POOL_CREDENTIAL_REJECTED_MESSAGE =
  'Differently pool credentials were rejected. Update the Blaxel pool credential secret in Differently, run reconcile, then retry open. Do not retry without refreshing the pool credential.'

export function isPoolCredentialRejection(status: number, message: string, code?: string): boolean {
  if (status === 401 || status === 403) return true
  if (code !== undefined && /auth|unauthorized|forbidden|credential/i.test(code)) return true
  return /credentials were rejected|credential reference|AUTHENTICATION_REQUIRED|unauthorized|invalid.?token/i.test(message)
}

function endpoint(baseUrl: string, path: string): URL {
  const url = new URL(baseUrl)
  const prefix = url.pathname.replace(/\/$/, '')
  url.pathname = `${prefix}${path.startsWith('/') ? path : `/${path}`}`
  url.search = ''
  url.hash = ''
  return url
}

function sandboxRecord(value: unknown): DifferentlySandbox {
  if (typeof value !== 'object' || value === null) throw new Error('Differently returned an unreadable sandbox')
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '' || typeof record.status !== 'string') {
    throw new Error('Differently returned an unreadable sandbox')
  }
  return {
    id: record.id,
    status: record.status,
    ...(typeof record.statusReason === 'string' && record.statusReason !== '' ? { statusReason: record.statusReason } : {}),
    ...(typeof record.template === 'string' && record.template !== '' ? { template: record.template } : {}),
  }
}

export class DifferentlyClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async createSandbox(body: unknown, idempotencyKey: string): Promise<DifferentlySandbox> {
    return sandboxRecord(await this.request('POST', '/v1/sandboxes', {
      json: body,
      headers: { 'Idempotency-Key': idempotencyKey },
      ok: [200, 202],
    }))
  }

  async getSandbox(id: string): Promise<DifferentlySandbox> {
    return sandboxRecord(await this.request('GET', `/v1/sandboxes/${encodeURIComponent(id)}`, { ok: [200] }))
  }

  async deleteSandbox(id: string): Promise<void> {
    try {
      await this.request('DELETE', `/v1/sandboxes/${encodeURIComponent(id)}`, { ok: [200, 202, 204] })
    } catch (error) {
      if (error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')) return
      throw error
    }
  }

  async exec(id: string, command: string, options: { cwd?: string; env?: Record<string, string>; timeoutSeconds?: number } = {}): Promise<DifferentlyExecResult> {
    // Differently runs commands under the image `/bin/sh` (often dash). Bash is
    // required for `set -o pipefail` used by review / Move back divergence.
    const value = await this.request('POST', `/v1/sandboxes/${encodeURIComponent(id)}/exec`, {
      json: {
        command: `bash -o pipefail -c ${shellQuote(command)}`,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
      },
      ok: [200],
      timeoutMs: ((options.timeoutSeconds ?? 60) + 30) * 1000,
    })
    if (typeof value !== 'object' || value === null) throw new Error('Differently returned an unreadable command result')
    const record = value as Record<string, unknown>
    if (typeof record.exitCode !== 'number') throw new Error('Differently returned an unreadable command result')
    return {
      exitCode: record.exitCode,
      stdout: typeof record.stdout === 'string' ? record.stdout : '',
      stderr: typeof record.stderr === 'string' ? record.stderr : '',
    }
  }

  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    const url = endpoint(this.baseUrl, `/v1/sandboxes/${encodeURIComponent(id)}/files/content`)
    url.searchParams.set('path', path)
    await this.send(url, {
      method: 'PUT',
      body: typeof data === 'string' ? data : data,
      headers: { 'content-type': 'application/octet-stream' },
      ok: [200, 204],
    })
  }

  async readFile(id: string, path: string): Promise<Uint8Array | undefined> {
    const url = endpoint(this.baseUrl, `/v1/sandboxes/${encodeURIComponent(id)}/files/content`)
    url.searchParams.set('path', path)
    try {
      const response = await this.send(url, { method: 'GET', headers: { accept: '*/*' }, ok: [200] })
      return new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      if (error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')) return undefined
      throw error
    }
  }

  async exposePort(id: string, port: number): Promise<{ port: number; url: string }> {
    const value = await this.request('POST', `/v1/sandboxes/${encodeURIComponent(id)}/ports`, {
      json: { port },
      ok: [200],
    })
    if (typeof value !== 'object' || value === null) throw new Error('Differently did not provide an address for the sandbox port')
    const record = value as Record<string, unknown>
    if (typeof record.url !== 'string' || record.url === '' || record.port !== port) {
      throw new Error('Differently did not provide an address for the sandbox port')
    }
    return { port, url: record.url }
  }

  private async request(method: string, path: string, options: {
    json?: unknown
    headers?: Record<string, string>
    ok: number[]
    timeoutMs?: number
  }): Promise<unknown> {
    const response = await this.send(endpoint(this.baseUrl, path), {
      method,
      ...(options.json === undefined ? {} : { body: JSON.stringify(options.json), headers: { 'content-type': 'application/json', ...options.headers } }),
      ...(options.json === undefined ? { headers: options.headers } : {}),
      ok: options.ok,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    if (response.status === 204) return undefined
    const text = await response.text()
    if (text === '') return undefined
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new Error('Differently returned an unreadable response')
    }
  }

  private async send(url: URL, options: {
    method: string
    body?: string | Uint8Array
    headers?: Record<string, string>
    ok: number[]
    timeoutMs?: number
  }): Promise<Response> {
    let response: Response
    try {
      response = await this.fetchImpl(url.toString(), {
        method: options.method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...options.headers,
        },
        ...(options.body === undefined ? {} : { body: options.body as BodyInit }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not reach Differently'
      throw new DifferentlyApiError(0, 'provider_unavailable', redactSecret(message, this.apiKey))
    }
    if (options.ok.includes(response.status)) return response
    const text = await response.text().catch(() => '')
    let code = 'internal'
    let message = `Differently request failed (HTTP ${String(response.status)})`
    try {
      const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }
      if (typeof parsed.error?.code === 'string') code = parsed.error.code
      if (typeof parsed.error?.message === 'string' && parsed.error.message !== '') message = parsed.error.message
    } catch { /* keep the status */ }
    const redacted = redactSecret(message, this.apiKey)
    if (isPoolCredentialRejection(response.status, redacted, code)) {
      throw new DifferentlyApiError(response.status, code === 'internal' ? 'credentials_rejected' : code, POOL_CREDENTIAL_REJECTED_MESSAGE)
    }
    throw new DifferentlyApiError(response.status, code, redacted)
  }
}
