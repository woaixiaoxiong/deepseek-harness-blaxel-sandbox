import { createHash } from 'node:crypto'
import { effectiveCloudSandboxView } from '../blaxel-settings.js'
import { bootCloudHost, cloudRequest, waitForCloudHost } from '../cloud/bootstrap.js'
import type { CloudBinding, PersistedSandboxBinding } from '../session-runtime/binding-store.js'
import { BlaxelSessionRuntime } from '../session-runtime/service.js'
import { divergenceReader } from '../web/divergence.js'
import {
  toCloudHostState,
  type BaselineRead,
  type BoundCloudHost,
  type CloudAgentSeed,
  type CloudFrozenTranscript,
  type CloudHostProvider,
  type CloudHostReport,
  type CloudHostState,
  type CloudResultFeed,
  type CloudSessionHandle,
  type PreparedCloudHost,
} from './provider.js'

type PreparedSandbox = Awaited<ReturnType<BlaxelSessionRuntime['prepare']>>
type SessionRuntime = Awaited<ReturnType<BlaxelSessionRuntime['bind']>>['runtime']

/**
 * Blaxel 0.1.4 host adapter.
 *
 * Delegates create, attach, bind, delete, binding reads, and status probes to
 * `BlaxelSessionRuntime`, sandbox access to `BlaxelRuntime`, and boot / preview /
 * freeze to the existing 0.1.4 helpers. `@blaxel/core` stays in those modules.
 * Tool-only filesystem attachment is not this provider.
 */
class BlaxelPreparedHost implements PreparedCloudHost {
  readonly kind = 'prepared' as const
  constructor(readonly inner: PreparedSandbox) {}

  get snapshot(): PreparedCloudHost['snapshot'] {
    return this.inner.snapshot
  }

  get workspaceRoot(): string {
    return this.inner.runtime.workspaceRoot
  }
}

class BlaxelConnectedHost implements CloudSessionHandle {
  constructor(readonly sessionId: string, readonly runtime: SessionRuntime) {}
}

class BlaxelBoundHost extends BlaxelConnectedHost implements BoundCloudHost {
  constructor(sessionId: string, runtime: SessionRuntime, readonly workspace: string) {
    super(sessionId, runtime)
  }

  get name(): string {
    return this.runtime.name
  }

  get cwd(): string {
    return this.runtime.cwd
  }
}

export class BlaxelCloudHostProvider implements CloudHostProvider {
  constructor(private readonly sessions: BlaxelSessionRuntime) {}

  async createHost(cwd: string): Promise<PreparedCloudHost> {
    // `true` opens the private DSH port. This is a full remote host, not a tool-only attachment.
    return new BlaxelPreparedHost(await this.sessions.prepare(cwd, 'move', true))
  }

  async discardPrepared(prepared: PreparedCloudHost): Promise<void> {
    await this.sessions.discard(this.prepared(prepared))
  }

  async bindHost(prepared: PreparedCloudHost, sessionId: string, title: string | undefined, cloud: CloudBinding): Promise<BoundCloudHost> {
    const session = await this.sessions.bind(this.prepared(prepared), sessionId, title, cloud)
    return new BlaxelBoundHost(sessionId, session.runtime, session.workspace)
  }

  async attachHost(sessionId: string): Promise<{ attachment: 'ready' | 'missing'; state: CloudHostState }> {
    const attachment = await this.sessions.reconnect(sessionId)
    if (attachment === 'missing') return { attachment, state: 'gone' }
    const phase = this.sessions.get(sessionId)?.runtime.phase ?? 'failed'
    return { attachment, state: toCloudHostState(phase) }
  }

  binding(sessionId: string): PersistedSandboxBinding | undefined {
    return this.sessions.binding(sessionId)
  }

  cloudOwner(sessionId: string): string | undefined {
    return this.sessions.cloudOwner(sessionId)
  }

  async status(): Promise<CloudHostReport> {
    return await this.sessions.status()
  }

  connect(sessionId: string, missing: string): CloudSessionHandle {
    const remote = this.sessions.get(sessionId)
    if (remote === undefined) throw new Error(missing)
    return new BlaxelConnectedHost(sessionId, remote.runtime)
  }

  async bootAgent(host: CloudSessionHandle, seed: CloudAgentSeed, settings: Record<string, unknown>, env: Record<string, string>): Promise<void> {
    const defaults = await this.sessions.defaults()
    let facts: { image?: string; memory?: number; region?: string; ttl?: string } = {}
    try {
      const runtime = this.connected(host).runtime as { sandboxFacts?: () => Promise<typeof facts> }
      if (typeof runtime.sandboxFacts === 'function') facts = await runtime.sandboxFacts()
    } catch { /* fall back to local defaults */ }
    const sandbox = effectiveCloudSandboxView({
      image: facts.image ?? defaults.image,
      memory: facts.memory ?? defaults.memory,
      ...(facts.region === undefined ? (defaults.region === undefined ? {} : { region: defaults.region }) : { region: facts.region }),
      ttl: facts.ttl ?? defaults.ttl,
      keepAlive: defaults.keepAlive,
    })
    await bootCloudHost(await this.sandbox(host), { ...seed, sandbox }, settings, env, {
      keepAlive: sandbox.keepAlive,
    })
  }

  async readWorkspaceText(host: CloudSessionHandle, relativePath: string): Promise<string | undefined> {
    if (relativePath === '' || relativePath.includes('\0') || relativePath.includes('..')) {
      throw new Error('Invalid workspace path')
    }
    try {
      const runtime = this.connected(host).runtime
      const sandbox = await this.sandbox(host)
      const absolute = `${String(runtime.workspaceRoot).replace(/\/$/, '')}/${relativePath}`
      const text = await sandbox.fs.read(absolute)
      return typeof text === 'string' ? text : undefined
    } catch {
      return undefined
    }
  }

  async agentRunning(host: CloudSessionHandle): Promise<boolean> {
    const sandbox = await this.sandbox(host)
    try {
      return (await sandbox.process.get('dsh-cloud-host')).status === 'running'
    } catch (error) {
      // Missing process only. Platform gone codes (WORKLOAD_*) must propagate so
      // reconnect can classify sandbox-missing instead of treating them as "not running".
      if (!(error instanceof Error) || !/status 404: process not found/i.test(error.message)) throw error
      return false
    }
  }

  async waitReady(host: CloudSessionHandle): Promise<void> {
    await waitForCloudHost(await this.sandbox(host), this.controlToken(host))
  }

  async startAgent(host: CloudSessionHandle): Promise<void> {
    await cloudRequest(await this.sandbox(host), this.controlToken(host), 'start')
  }

  async openPreview(host: CloudSessionHandle): Promise<{ url: string }> {
    const result = await cloudRequest(await this.sandbox(host), this.controlToken(host), 'open')
    if (typeof result.url !== 'string') throw new Error('The cloud session did not provide its browser address')
    return { url: result.url }
  }

  async review(sessionId: string): Promise<Record<string, unknown>> {
    const read = await this.readBaseline(this.connect(sessionId, 'Reconnect the sandbox before reviewing its changes'))
    if (!read.available) throw new Error(read.reason)
    if (read.patch.truncated) throw new Error('The changes exceed the automatic 1 MiB patch limit')
    return {
      divergence: read.divergence,
      patch: read.patch.text,
      reviewHash: createHash('sha256').update(read.patch.text).digest('hex'),
    }
  }

  async readBaseline(host: CloudSessionHandle): Promise<BaselineRead> {
    const reader = divergenceReader(this.connected(host).runtime)
    const report = await reader.read()
    if (!report.available) return report
    return { available: true, divergence: report.divergence, patch: await reader.patch() }
  }

  async freeze(host: CloudSessionHandle): Promise<CloudFrozenTranscript> {
    return parseFrozenTranscript(await cloudRequest(await this.sandbox(host), this.controlToken(host), 'freeze'))
  }

  async pullResults(host: CloudSessionHandle, reviewHash: string): Promise<CloudResultFeed> {
    const frozen = await this.freeze(host)
    const read = await this.readBaseline(host)
    if (!read.available) throw new Error(read.reason)
    if (read.patch.truncated) throw new Error('The changes exceed the automatic 1 MiB patch limit')
    const hash = createHash('sha256').update(read.patch.text).digest('hex')
    if (hash !== reviewHash) throw new Error('The sandbox changed after your review. Review the latest changes before applying them.')
    return { frozen, divergence: read.divergence, patch: read.patch, reviewHash: hash }
  }

  async releaseFreeze(host: CloudSessionHandle): Promise<void> {
    await cloudRequest(await this.sandbox(host), this.controlToken(host), 'release')
  }

  async deleteHost(sessionId: string): Promise<void> {
    await this.sessions.close(sessionId)
  }

  updateBinding(sessionId: string, cloud: CloudBinding): void {
    this.sessions.updateCloud(sessionId, cloud)
  }

  migrateBinding(sessionId: string, nextSourceRoot: string): PersistedSandboxBinding {
    return this.sessions.migrateBinding(sessionId, nextSourceRoot)
  }

  reportProgress(step: 'host' | 'ready', error?: string): void {
    this.sessions.cloudProgress(step, error)
  }

  private prepared(host: PreparedCloudHost): PreparedSandbox {
    if (!(host instanceof BlaxelPreparedHost)) throw new Error('This prepared host belongs to a different cloud provider')
    return host.inner
  }

  private connected(host: CloudSessionHandle): BlaxelConnectedHost {
    if (!(host instanceof BlaxelConnectedHost)) throw new Error('This cloud host belongs to a different provider')
    return host
  }

  private controlToken(host: CloudSessionHandle): string {
    const cloud = this.sessions.binding(this.connected(host).sessionId)?.cloud
    if (cloud === undefined) throw new Error('Reconnect the cloud sandbox before opening the session')
    return cloud.controlToken
  }

  private async sandbox(host: CloudSessionHandle) {
    return await this.connected(host).runtime.getSandbox()
  }
}

function parseFrozenTranscript(value: Record<string, unknown>): CloudFrozenTranscript {
  if (typeof value.session !== 'object' || value.session === null) throw new Error('The cloud checkpoint is missing its session')
  const related = value.related === undefined ? [] : value.related
  if (!Array.isArray(related)) throw new Error('The cloud checkpoint related list is invalid')
  return {
    session: value.session as CloudFrozenTranscript['session'],
    related: related as CloudFrozenTranscript['related'],
    ...(value.images === undefined ? {} : { images: value.images as CloudFrozenTranscript['images'] }),
    ...(value.draft === undefined ? {} : { draft: value.draft as CloudFrozenTranscript['draft'] }),
    ...(value.continueTask === true ? { continueTask: true } : {}),
  }
}

/**
 * Unwired Blaxel direct adapter.
 *
 * The running cloud path is Differently: `cloud-host/index.ts` exports
 * `cloudHostProvider` from `differently-adapter.ts`. This function stays so
 * existing direct-adapter tests can still construct `BlaxelCloudHostProvider`.
 * Move, review, and return do not call it.
 */
export function cloudHostProvider(ctx: { blaxelSessions: BlaxelSessionRuntime }): CloudHostProvider {
  return new BlaxelCloudHostProvider(ctx.blaxelSessions)
}
