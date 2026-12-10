import { createHash, randomUUID } from 'node:crypto'
import { createGitWorkspaceSnapshot, inspectGitWorkspace, removeGitWorkspaceSnapshot, type GitWorkspaceSnapshot } from '../web/workspace-snapshot.js'
import {
  differentlyOptionsFrom,
  differentlySandboxCreateBody,
  redactSecret,
  requireBlaxelWorkspace,
  requireDifferentlyRuntime,
  type DifferentlyRuntimeConfig,
  type DifferentlyRuntimeOptions,
} from '../differently-settings.js'
import { migratePersistedBindingRoots } from './session-migrate.js'
import { SandboxBindingStore, defaultBindingStorePath, type CloudBinding, type PersistedSandboxBinding } from '../session-runtime/binding-store.js'
import { boundPatchText, summarizeReport } from '../web/divergence.js'
import { baselineGit } from '../runtime/baseline.js'
import { resolveRuntimePaths } from '../runtime/paths.js'
import { shellQuote } from '../shared/shell.js'
import { decodeBase64Text } from '../shared/transport.js'
import type { LaunchProgress } from '../web/launch-progress.js'
import {
  toCloudHostState,
  type BaselineRead,
  type BoundCloudHost,
  type CloudAgentSeed,
  type CloudFrozenTranscript,
  type CloudHostProvider,
  type CloudHostReport,
  type CloudHostSessionStatus,
  type CloudHostState,
  type CloudResultFeed,
  type CloudSessionHandle,
  type PreparedCloudHost,
} from './provider.js'
import {
  DifferentlyApiError,
  DifferentlyClient,
  POOL_CREDENTIAL_REJECTED_MESSAGE,
  SANDBOX_GONE_MESSAGE,
  isPoolCredentialRejection,
} from './differently-client.js'
import { PREVIEW_PORT, bootDifferentlyGuest, differentlyGuestRunning, prepareDifferentlyWorkspace } from './differently-boot.js'

/** First waitRunning / waitReady delay; grows up to the cap so ready sandboxes return quickly. */
export const DIFFERENTLY_POLL_INITIAL_MS = 250
export const DIFFERENTLY_POLL_MAX_MS = 1_000
/** Re-check guest process at most this often while health is still coming up. */
export const DIFFERENTLY_PROCESS_CHECK_MS = 5_000
export const DIFFERENTLY_WAIT_READY_MS = 60_000
export const DIFFERENTLY_WAIT_RUNNING_MS = 120_000
/**
 * Share one Differently POST /ports result across boot → waitReady → start → openPreview.
 * cloudHostProvider() builds a fresh adapter per call, so this lives at module scope.
 */
export const DIFFERENTLY_PREVIEW_CACHE_MS = 10 * 60 * 1000

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/
const progressByStore = new Map<string, LaunchProgress | undefined>()
const previewUrlBySandbox = new Map<string, { url: string; at: number }>()
let opening = false

class DifferentlyPreparedHost implements PreparedCloudHost {
  readonly kind = 'prepared' as const
  constructor(
    readonly snapshot: { repoRoot: string },
    readonly workspaceRoot: string,
    readonly sandboxId: string,
    readonly sandboxName: string,
    readonly remoteCwd: string,
    readonly baselineCommit: string,
    readonly files: GitWorkspaceSnapshot,
  ) {}
}

class DifferentlyConnectedHost implements CloudSessionHandle {
  constructor(readonly sessionId: string) {}
}

class DifferentlyBoundHost extends DifferentlyConnectedHost implements BoundCloudHost {
  constructor(sessionId: string, readonly name: string, readonly workspace: string, readonly cwd: string) {
    super(sessionId)
  }
}

function aliasFor(hostId: string): string {
  const alias = hostId.toLowerCase().replaceAll('_', '-')
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(alias)) {
    throw new Error('Differently returned a sandbox id that cannot be stored')
  }
  return alias
}

function hostIdOf(binding: PersistedSandboxBinding): string {
  const id = binding.hostId ?? binding.sandboxName
  if (!HOST_ID.test(id)) throw new Error('The saved sandbox id is not a Differently sandbox')
  return id
}

/**
 * Preview health and other control calls stay on the preview address.
 * Blaxel's preview URL carries its credential in the query string
 * (`bl_preview_token`). Dropping that query makes the preview gateway
 * reject the request. The fragment is not a credential and is not sent.
 */
function controlUrl(base: string): string {
  const url = new URL(base)
  const prefix = url.pathname.replace(/\/$/, '')
  url.pathname = `${prefix}/blaxel/api/cloud-control`
  url.hash = ''
  return url.toString()
}

export class DifferentlyCloudHostProvider implements CloudHostProvider {
  private readonly options: DifferentlyRuntimeOptions

  constructor(options: DifferentlyRuntimeOptions = {}) {
    this.options = options
  }

  async createHost(cwd: string): Promise<PreparedCloudHost> {
    const config = await requireDifferentlyRuntime(this.options)
    if (opening) throw new Error('Another sandbox session is already starting')
    opening = true
    let snapshot: GitWorkspaceSnapshot | undefined
    let sandboxId: string | undefined
    try {
      snapshot = await (this.options.snapshotWorktree ?? (async (root: string) => createGitWorkspaceSnapshot(await inspectGitWorkspace(root))))(cwd)
      const client = this.client(config)
      const created = await client.createSandbox(differentlySandboxCreateBody(config), randomUUID())
      sandboxId = created.id
      if (!HOST_ID.test(created.id)) throw new Error('Differently returned a sandbox id that cannot be stored')
      if (created.status !== 'running') await this.waitRunning(client, created.id, config.apiKey)
      const baselineCommit = await prepareDifferentlyWorkspace(client, created.id, snapshot.archivePath, snapshot.repoRoot, snapshot.remoteCwd)
      return new DifferentlyPreparedHost(
        { repoRoot: snapshot.repoRoot },
        '/workspace',
        created.id,
        aliasFor(created.id),
        snapshot.remoteCwd,
        baselineCommit,
        snapshot,
      )
    } catch (error) {
      if (sandboxId !== undefined) await this.client(config).deleteSandbox(sandboxId).catch(() => undefined)
      if (snapshot !== undefined) await removeGitWorkspaceSnapshot(snapshot).catch(() => undefined)
      throw this.failClosed(error, config.apiKey)
    } finally {
      opening = false
    }
  }

  async discardPrepared(prepared: PreparedCloudHost): Promise<void> {
    const host = this.prepared(prepared)
    previewUrlBySandbox.delete(host.sandboxId)
    const config = await requireDifferentlyRuntime(this.options)
    await this.client(config).deleteSandbox(host.sandboxId)
    await removeGitWorkspaceSnapshot(host.files)
  }

  async bindHost(prepared: PreparedCloudHost, sessionId: string, title: string | undefined, cloud: CloudBinding): Promise<BoundCloudHost> {
    const host = this.prepared(prepared)
    if (this.store().get(sessionId) !== undefined) throw new Error('This session already has a sandbox runtime')
    const workspace = await this.workspaceName()
    const binding: PersistedSandboxBinding = {
      ...(title === undefined ? {} : { title }),
      sessionId,
      sandboxName: host.sandboxName,
      hostId: host.sandboxId,
      baselineCommit: host.baselineCommit,
      cwd: host.remoteCwd,
      workspaceRoot: host.workspaceRoot,
      sourceRoot: host.files.repoRoot,
      startedAt: Date.now(),
      workspace,
      environment: 'production',
      provenance: {
        repoRoot: host.files.repoRoot,
        cwd: host.files.cwd,
        remoteCwd: host.files.remoteCwd,
        fileCount: host.files.fileCount,
        skippedSensitive: host.files.skippedSensitive,
        archiveBytes: host.files.archiveBytes,
        ...(host.files.branch === undefined ? {} : { branch: host.files.branch }),
        ...(host.files.commit === undefined ? {} : { commit: host.files.commit }),
      },
      cloud,
    }
    this.store().save(binding)
    await removeGitWorkspaceSnapshot(host.files)
    return new DifferentlyBoundHost(sessionId, host.sandboxName, workspace, host.remoteCwd)
  }

  async attachHost(sessionId: string): Promise<{ attachment: 'ready' | 'missing'; state: CloudHostState }> {
    const binding = this.binding(sessionId)
    if (binding?.cloud === undefined) throw new Error('This session is local; it has no sandbox to reconnect')
    try {
      const config = await requireDifferentlyRuntime(this.options)
      const sandbox = await this.client(config).getSandbox(hostIdOf(binding))
      if (sandbox.status === 'terminated') return { attachment: 'missing', state: 'gone' }
      const phase = sandbox.status === 'running' ? 'ready' : sandbox.status === 'failed' ? 'failed' : 'creating'
      return { attachment: 'ready', state: toCloudHostState(phase) }
    } catch (error) {
      if (error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')) {
        return { attachment: 'missing', state: 'gone' }
      }
      throw error instanceof Error && error.message === SANDBOX_GONE_MESSAGE ? error : this.failClosed(error)
    }
  }

  binding(sessionId: string): PersistedSandboxBinding | undefined {
    return this.store().get(sessionId)
  }

  cloudOwner(sessionId: string): string | undefined {
    for (const binding of this.store().list()) {
      if (binding.cloud !== undefined && (binding.sessionId === sessionId || binding.cloud.related?.some(item => item.id === sessionId))) return binding.sessionId
    }
    return undefined
  }

  async status(): Promise<CloudHostReport> {
    const bindings = this.store().list().filter(item => item.cloud !== undefined)
    let config: DifferentlyRuntimeConfig | undefined
    let configError: string | undefined
    try { config = await requireDifferentlyRuntime(this.options) } catch (error) {
      configError = error instanceof Error ? error.message : 'Differently is not configured'
    }
    const sandboxes: CloudHostSessionStatus[] = []
    for (const binding of bindings) {
      sandboxes.push(await this.sessionStatus(binding, config, configError))
    }
    const progress = progressByStore.get(this.bindingsPath())
    return { sandboxes, ...(progress === undefined ? {} : { progress }) }
  }

  connect(sessionId: string, missing: string): CloudSessionHandle {
    const binding = this.binding(sessionId)
    if (binding?.cloud === undefined) throw new Error(missing)
    return new DifferentlyConnectedHost(sessionId)
  }

  async bootAgent(host: CloudSessionHandle, seed: CloudAgentSeed, settings: Record<string, unknown>, env: Record<string, string>): Promise<void> {
    const config = await requireDifferentlyRuntime(this.options)
    const binding = this.connectedBinding(host)
    const workspace = await this.workspaceName()
    const preview = await this.previewUrl(host)
    await bootDifferentlyGuest(this.client(config), hostIdOf(binding), { ...seed, workspace }, settings, env, config, undefined, preview)
  }

  async readWorkspaceText(host: CloudSessionHandle, relativePath: string): Promise<string | undefined> {
    if (relativePath === '' || relativePath.includes('\0') || relativePath.includes('..')) throw new Error('Invalid workspace path')
    const config = await requireDifferentlyRuntime(this.options)
    const binding = this.connectedBinding(host)
    const absolute = `${binding.workspaceRoot.replace(/\/$/, '')}/${relativePath}`
    try {
      const bytes = await this.client(config).readFile(hostIdOf(binding), absolute)
      return bytes === undefined ? undefined : new TextDecoder().decode(bytes)
    } catch (error) {
      if (error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')) throw new Error(SANDBOX_GONE_MESSAGE)
      return undefined
    }
  }

  async agentRunning(host: CloudSessionHandle): Promise<boolean> {
    const config = await requireDifferentlyRuntime(this.options)
    return await differentlyGuestRunning(this.client(config), hostIdOf(this.connectedBinding(host)))
  }

  async waitReady(host: CloudSessionHandle): Promise<void> {
    const deadline = Date.now() + DIFFERENTLY_WAIT_READY_MS
    let previewUrl: string | undefined
    let delayMs = DIFFERENTLY_POLL_INITIAL_MS
    let nextProcessCheck = 0
    while (true) {
      try {
        if (previewUrl === undefined) previewUrl = await this.previewUrl(host)
        await this.controlAt(previewUrl, host, 'health')
        return
      } catch (error) {
        if (error instanceof Error && error.message === SANDBOX_GONE_MESSAGE) throw error
        if (error instanceof Error && error.message === POOL_CREDENTIAL_REJECTED_MESSAGE) throw error
        if (isUnrecoverableOpenError(error)) throw error
        // Only drop the URL when expose itself failed; health/start failures keep the cached ports result.
        if (isPreviewExposeError(error)) {
          this.forgetPreview(host)
          previewUrl = undefined
        }
        const now = Date.now()
        if (now >= deadline) throw error
        if (now >= nextProcessCheck) {
          if (!await this.agentRunning(host)) throw error
          nextProcessCheck = now + DIFFERENTLY_PROCESS_CHECK_MS
        }
        await new Promise(resolve => setTimeout(resolve, delayMs))
        delayMs = Math.min(delayMs * 2, DIFFERENTLY_POLL_MAX_MS)
      }
    }
  }

  async startAgent(host: CloudSessionHandle): Promise<void> {
    await this.control(host, 'start')
  }

  async openPreview(host: CloudSessionHandle): Promise<{ url: string }> {
    try {
      return { url: await this.previewUrl(host) }
    } catch (error) {
      if (error instanceof Error && error.message === SANDBOX_GONE_MESSAGE) throw error
      throw error
    }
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
    const binding = this.connectedBinding(host)
    if (binding.baselineCommit === undefined) return { available: false, reason: 'The divergence baseline is still being created' }
    const config = await requireDifferentlyRuntime(this.options)
    const client = this.client(config)
    const id = hostIdOf(binding)
    const paths = resolveRuntimePaths({ cwd: binding.cwd, workspaceRoot: binding.workspaceRoot, sourceRoot: binding.sourceRoot })
    const pair = baselineGit(paths)
    const statusFile = shellQuote(`${paths.runtimeRoot}/divergence.status`)
    const statFile = shellQuote(`${paths.runtimeRoot}/divergence.shortstat`)
    try {
      const report = await client.exec(id, [
        'set -o pipefail',
        `${pair} add -A -N >/dev/null 2>&1 || true`,
        `${pair} diff --name-status --no-renames -z ${shellQuote(binding.baselineCommit)} | while IFS= read -r -d '' dsh_status && IFS= read -r -d '' dsh_path; do printf '%-2s %s\\0' "$dsh_status" "$dsh_path"; done > ${statusFile} || exit 3`,
        `${pair} diff --shortstat ${shellQuote(binding.baselineCommit)} > ${statFile} || exit 4`,
        `head -c 524288 ${statusFile} | base64 -w0`,
        `printf '\\n%s\\n' "$(wc -c < ${statusFile})"`,
        `cat ${statFile}`,
      ].join('; '), { cwd: binding.workspaceRoot, timeoutSeconds: 25 })
      if (report.exitCode !== 0 && report.exitCode !== 141) return { available: false, reason: 'Divergence unavailable' }
      const patch = await client.exec(id, [
        'set -o pipefail',
        `${pair} add -A -N >/dev/null 2>&1 || true`,
        `${pair} diff --binary --no-renames ${shellQuote(binding.baselineCommit)} | head -c 1048577 | base64 -w0`,
      ].join('; '), { cwd: binding.workspaceRoot, timeoutSeconds: 25 })
      if (patch.exitCode !== 0 && patch.exitCode !== 141) return { available: false, reason: 'Divergence unavailable' }
      return {
        available: true,
        divergence: summarizeReport(report.stdout),
        patch: {
          commit: binding.baselineCommit,
          ...boundPatchText(decodeBase64Text(patch.stdout.trim(), 'patch')),
          checkedAt: new Date().toISOString(),
        },
      }
    } catch (error) {
      if (error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')) throw new Error(SANDBOX_GONE_MESSAGE)
      return { available: false, reason: 'Divergence unavailable' }
    }
  }

  async freeze(host: CloudSessionHandle): Promise<CloudFrozenTranscript> {
    return parseFrozenTranscript(await this.control(host, 'freeze'))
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
    await this.control(host, 'release')
  }

  async deleteHost(sessionId: string): Promise<void> {
    const binding = this.binding(sessionId)
    if (binding === undefined) return
    try {
      const id = hostIdOf(binding)
      previewUrlBySandbox.delete(id)
      const config = await requireDifferentlyRuntime(this.options)
      await this.client(config).deleteSandbox(id)
    } catch (error) {
      if (!(error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found'))) throw error
    }
    this.store().remove(sessionId)
  }

  updateBinding(sessionId: string, cloud: CloudBinding): void {
    const binding = this.binding(sessionId)
    if (binding === undefined) throw new Error('The cloud session binding is missing')
    this.store().save({ ...binding, cloud })
  }

  migrateBinding(sessionId: string, nextSourceRoot: string): PersistedSandboxBinding {
    const binding = this.binding(sessionId)
    if (binding === undefined) throw new Error('The cloud session binding is missing')
    const migrated = migratePersistedBindingRoots(binding, nextSourceRoot)
    if (migrated === binding) return binding
    this.store().save(migrated)
    return migrated
  }

  reportProgress(step: 'host' | 'ready', error?: string): void {
    const key = this.bindingsPath()
    const existing = progressByStore.get(key)
    const now = new Date().toISOString()
    progressByStore.set(key, {
      kind: 'move',
      step,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      ...(error === undefined ? {} : { error }),
    })
  }

  private prepared(host: PreparedCloudHost): DifferentlyPreparedHost {
    if (!(host instanceof DifferentlyPreparedHost)) throw new Error('This prepared host belongs to a different cloud provider')
    return host
  }

  private connectedBinding(host: CloudSessionHandle): PersistedSandboxBinding {
    if (!(host instanceof DifferentlyConnectedHost)) throw new Error('This cloud host belongs to a different provider')
    const binding = this.binding(host.sessionId)
    if (binding?.cloud === undefined) throw new Error('Reconnect the cloud sandbox before opening the session')
    return binding
  }

  private store(): SandboxBindingStore {
    return new SandboxBindingStore(this.bindingsPath())
  }

  private bindingsPath(): string {
    return this.options.bindingsPath ?? defaultBindingStorePath()
  }

  private workspaceName(): Promise<string> {
    return requireBlaxelWorkspace(process.env, this.options.blaxelConfigPath)
  }

  private client(config: DifferentlyRuntimeConfig): DifferentlyClient {
    return new DifferentlyClient(config.baseUrl, config.apiKey, this.options.fetchImpl ?? fetch)
  }

  private async waitRunning(client: DifferentlyClient, id: string, secret: string): Promise<void> {
    const deadline = Date.now() + DIFFERENTLY_WAIT_RUNNING_MS
    let delayMs = 0
    while (Date.now() < deadline) {
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
      const sandbox = await client.getSandbox(id)
      if (sandbox.status === 'running') return
      if (sandbox.status === 'failed' || sandbox.status === 'terminated') {
        const reason = sandbox.statusReason === undefined ? '' : `: ${redactSecret(sandbox.statusReason, secret)}`
        const detail = redactSecret(`Differently sandbox is ${sandbox.status}${reason}`, secret)
        if (isPoolCredentialRejection(0, detail)) throw new Error(POOL_CREDENTIAL_REJECTED_MESSAGE)
        throw new Error(detail)
      }
      delayMs = delayMs === 0 ? DIFFERENTLY_POLL_INITIAL_MS : Math.min(Math.max(delayMs * 2, DIFFERENTLY_POLL_INITIAL_MS), DIFFERENTLY_POLL_MAX_MS)
    }
    throw new Error('Differently sandbox stayed queued')
  }

  private forgetPreview(host: CloudSessionHandle): void {
    try {
      previewUrlBySandbox.delete(hostIdOf(this.connectedBinding(host)))
    } catch { /* binding may already be gone */ }
  }

  private async previewUrl(host: CloudSessionHandle): Promise<string> {
    const config = await requireDifferentlyRuntime(this.options)
    const binding = this.connectedBinding(host)
    const id = hostIdOf(binding)
    const cached = previewUrlBySandbox.get(id)
    if (cached !== undefined && Date.now() - cached.at < DIFFERENTLY_PREVIEW_CACHE_MS) return cached.url
    try {
      const url = (await this.client(config).exposePort(id, PREVIEW_PORT)).url
      previewUrlBySandbox.set(id, { url, at: Date.now() })
      return url
    } catch (error) {
      previewUrlBySandbox.delete(id)
      if (error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')) throw new Error(SANDBOX_GONE_MESSAGE)
      throw this.failClosed(error, config.apiKey)
    }
  }

  private async control(host: CloudSessionHandle, command: string): Promise<Record<string, unknown>> {
    return await this.controlAt(await this.previewUrl(host), host, command)
  }

  private async controlAt(previewUrl: string, host: CloudSessionHandle, command: string): Promise<Record<string, unknown>> {
    const binding = this.connectedBinding(host)
    const token = binding.cloud?.controlToken
    if (token === undefined) throw new Error('Reconnect the cloud sandbox before opening the session')
    const response = await (this.options.fetchImpl ?? fetch)(controlUrl(previewUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-dsh-cloud-command': command === 'open' ? 'health' : command },
      signal: AbortSignal.timeout(command === 'freeze' ? 360_000 : 60_000),
    })
    const text = await response.text()
    let payload: Record<string, unknown>
    try { payload = JSON.parse(text) as Record<string, unknown> } catch { throw new Error('The cloud session returned an unreadable response') }
    if (!response.ok || payload.ok !== true) {
      const detail = typeof payload.error === 'string' ? payload.error : 'The cloud session could not be reached'
      if (isPoolCredentialRejection(response.status, detail)) throw new Error(POOL_CREDENTIAL_REJECTED_MESSAGE)
      throw new Error(detail)
    }
    if (command === 'open') return { url: previewUrl }
    return payload
  }

  private async sessionStatus(binding: PersistedSandboxBinding, config: DifferentlyRuntimeConfig | undefined, configError?: string): Promise<CloudHostSessionStatus> {
    let state: CloudHostSessionStatus['state'] = 'failed'
    let error: string | undefined
    if (config === undefined) {
      error = configError ?? 'Differently is not configured'
    } else {
      try {
        const sandbox = await this.client(config).getSandbox(hostIdOf(binding))
        if (sandbox.status === 'terminated') state = 'missing'
        else if (sandbox.status === 'running') state = 'ready'
        else if (sandbox.status === 'failed') state = 'failed'
        else state = 'creating'
        if (sandbox.statusReason !== undefined && state !== 'ready') error = redactSecret(sandbox.statusReason, config.apiKey)
      } catch (cause) {
        if (cause instanceof DifferentlyApiError && (cause.status === 404 || cause.code === 'not_found')) state = 'missing'
        else error = cause instanceof Error ? redactSecret(cause.message, config.apiKey) : 'Could not reach Differently'
      }
    }
    return {
      sessionId: binding.sessionId,
      ...(binding.title === undefined ? {} : { title: binding.title }),
      workspace: binding.workspace,
      environment: binding.environment,
      state,
      sandbox: {
        name: binding.sandboxName,
        cwd: binding.cwd,
        workspaceRoot: binding.workspaceRoot,
        sourceCwd: binding.sourceRoot,
        startedAt: new Date(binding.startedAt).toISOString(),
        uptimeMs: Math.max(0, Date.now() - binding.startedAt),
        ...(config === undefined ? {} : { image: config.image, memory: config.memoryMiB, ttl: config.ttl, ...(config.region === undefined ? {} : { region: config.region }) }),
      },
      provenance: binding.provenance,
      live: { processes: 0 },
      ...(error === undefined ? {} : { error }),
      ...(binding.cloud === undefined ? {} : { cloud: { phase: binding.cloud.phase } }),
    }
  }

  private failClosed(error: unknown, secret?: string): Error {
    if (error instanceof DifferentlyApiError) {
      if (isPoolCredentialRejection(error.status, error.message, error.code)) {
        return new DifferentlyApiError(error.status, error.code, POOL_CREDENTIAL_REJECTED_MESSAGE)
      }
      return error
    }
    if (error instanceof Error) {
      const redacted = redactSecret(error.message, secret)
      if (isPoolCredentialRejection(0, redacted)) return new Error(POOL_CREDENTIAL_REJECTED_MESSAGE)
      return redacted === error.message ? error : new Error(redacted)
    }
    return new Error('Cloud setup failed')
  }
}

function isUnrecoverableOpenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.message === POOL_CREDENTIAL_REJECTED_MESSAGE) return true
  return isPoolCredentialRejection(0, error.message)
}

/** True when Differently POST /ports (or its wrapper) failed — not a guest health miss. */
function isPreviewExposeError(error: unknown): boolean {
  if (error instanceof DifferentlyApiError) return true
  if (!(error instanceof Error)) return false
  return error.message === POOL_CREDENTIAL_REJECTED_MESSAGE || error.message === SANDBOX_GONE_MESSAGE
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

/** Test helper: drop shared preview URLs between cases. */
export function clearDifferentlyPreviewCache(): void {
  previewUrlBySandbox.clear()
}

export function cloudHostProvider(ctx: object = {}): CloudHostProvider {
  return new DifferentlyCloudHostProvider(differentlyOptionsFrom(ctx) ?? {})
}
