import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/** Differently create floor and unset fallback — short TTLs surface as Preparing / sandbox gone. */
export const DEFAULT_CLOUD_TTL = '2h'
/** Create always requests at least two hours, even when blaxel-sandbox.json still says 30m/1h. */
export const MIN_DIFFERENTLY_CLOUD_TTL_SECONDS = 2 * 60 * 60
const MIN_SANDBOX_MEMORY = 512
/** Pool used when neither the environment nor differently.json names one. */
const DEFAULT_DIFFERENTLY_POOL = 'blaxel'

/**
 * Differently connection saved for the cloud host.
 * The project API key is written to a private file and is never returned.
 */
export interface DifferentlySettingsInput {
  baseUrl: string
  image: string
  pool: string
  projectId: string
  apiKey?: string
  cpu?: number
}

export interface DifferentlyPublicSettings {
  baseUrl: string
  image: string
  /** Image addresses the settings page can offer. The selected `image` is the create template. */
  images: string[]
  pool: string
  projectId: string
  cpu: number
  apiKeyConfigured: boolean
}

export interface DifferentlyPaths {
  settings: string
  defaults: string
}

export interface DifferentlyRuntimeOptions {
  settingsPath?: string
  defaultsPath?: string
  bindingsPath?: string
  /** Blaxel CLI config. Defaults to ~/.blaxel/config.yaml. */
  blaxelConfigPath?: string
  fetchImpl?: typeof fetch
  snapshotWorktree?: (cwd: string) => Promise<import('./web/workspace-snapshot.js').GitWorkspaceSnapshot>
}

/** Thrown when Differently is not configured. Callers must not continue locally. */
export class DifferentlyConfigError extends Error {
  readonly code = 'differently-config'
  readonly localFallback = false

  constructor(message: string) {
    super(message)
    this.name = 'DifferentlyConfigError'
  }
}

interface StoredDifferentlySettings {
  baseUrl: string
  image: string
  pool: string
  projectId: string
  apiKey: string
  cpu: number
}

interface SandboxEnvironment {
  image?: string
  memoryMiB: number
  ttl: string
  region?: string
  keepAlive: boolean
}

export interface DifferentlyRuntimeConfig {
  baseUrl: string
  apiKey: string
  projectId: string
  image: string
  pool: string
  cpu: number
  memoryMiB: number
  ttl: string
  ttlSeconds: number
  region?: string
  keepAlive: boolean
}

const IMAGE = /^[^\s\0]{1,256}$/
const POOL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
const BLAXEL_WORKSPACE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/
const API_KEY = /^[^\s\0]{1,512}$/

export function defaultDifferentlyPaths(env: NodeJS.ProcessEnv = process.env): DifferentlyPaths {
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  const directory = join(configHome, 'deepseek-harness')
  return {
    settings: join(directory, 'differently.json'),
    defaults: join(directory, 'blaxel-sandbox.json'),
  }
}

export function differentlyOptionsFrom(ctx: object): DifferentlyRuntimeOptions | undefined {
  if (!('differently' in ctx)) return undefined
  const value = (ctx as { differently?: unknown }).differently
  if (value === undefined || typeof value !== 'object' || value === null) return undefined
  return value as DifferentlyRuntimeOptions
}

function pathsFrom(options?: DifferentlyRuntimeOptions, env: NodeJS.ProcessEnv = process.env): DifferentlyPaths {
  const defaults = defaultDifferentlyPaths(env)
  return {
    settings: options?.settingsPath ?? defaults.settings,
    defaults: options?.defaultsPath ?? defaults.defaults,
  }
}

export function redactSecret(text: string, secret: string | undefined): string {
  if (secret === undefined || secret === '') return text
  return text.split(secret).join('[redacted]')
}

function optionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim()
  return value === undefined || value === '' ? undefined : value
}

/**
 * Workspace the guest must match against the preview edge.
 * `BL_WORKSPACE` wins, then the workspace selected in the Blaxel CLI login.
 * An empty result fails. There is no built-in name.
 */
export async function requireBlaxelWorkspace(env: NodeJS.ProcessEnv = process.env, configPath?: string): Promise<string> {
  const fromEnv = optionalEnv(env, 'BL_WORKSPACE')
  if (fromEnv !== undefined) return validBlaxelWorkspace(fromEnv)
  const path = configPath ?? join(homedir(), '.blaxel', 'config.yaml')
  let parsed: unknown
  try {
    parsed = parseYaml(await readFile(path, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new DifferentlyConfigError('Blaxel workspace name is not configured')
    }
    throw new DifferentlyConfigError('Saved Blaxel login could not be read')
  }
  const selected = cliWorkspace(parsed)
  if (selected === undefined) throw new DifferentlyConfigError('Blaxel workspace name is not configured')
  return validBlaxelWorkspace(selected)
}

function validBlaxelWorkspace(value: string): string {
  if (!BLAXEL_WORKSPACE.test(value)) throw new DifferentlyConfigError('Use a valid Blaxel workspace name')
  return value
}

function cliWorkspace(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const context = (value as { context?: unknown }).context
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return undefined
  const workspace = (context as { workspace?: unknown }).workspace
  return typeof workspace === 'string' ? optionalEnv({ BL_WORKSPACE: workspace }, 'BL_WORKSPACE') : undefined
}

/** `DSH_DIFFERENTLY_POOL`, then the saved pool, then `blaxel`. */
function effectivePool(env: NodeJS.ProcessEnv, storedPool: string): string {
  return optionalEnv(env, 'DSH_DIFFERENTLY_POOL') ?? (storedPool === '' ? DEFAULT_DIFFERENTLY_POOL : storedPool)
}

export function validateDifferentlyBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 300 || value.includes('\0')) throw new Error('Use a valid Differently address')
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new Error('Use a valid Differently address') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Differently address must be http or https')
  if (url.username !== '' || url.password !== '') throw new Error('Put the project API key in its own field, not in the address')
  if (url.hash !== '') throw new Error('Use a valid Differently address')
  url.hash = ''
  url.search = ''
  const text = url.toString().replace(/\/$/, '')
  return text
}

export function validateDifferentlyImage(value: unknown): string {
  if (typeof value !== 'string' || !IMAGE.test(value.trim())) throw new Error('Use a valid sandbox image')
  return value.trim()
}

/** Keeps the first copy of each usable image address. Invalid or blank entries are dropped. */
export function differentlyImageChoices(values: readonly (string | undefined)[]): string[] {
  const images: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (value === undefined) continue
    const image = value.trim()
    if (image === '' || seen.has(image) || !IMAGE.test(image)) continue
    seen.add(image)
    images.push(image)
  }
  return images
}

export function validateDifferentlyPool(value: unknown): string {
  if (typeof value !== 'string' || !POOL.test(value.trim())) throw new Error('Use the Differently pool that should run this sandbox')
  return value.trim()
}

export function validateDifferentlyProjectId(value: unknown): string {
  if (typeof value !== 'string' || !PROJECT_ID.test(value.trim())) throw new Error('Use a Differently project id')
  return value.trim()
}

export function validateDifferentlyApiKey(value: unknown): string {
  if (typeof value !== 'string' || !API_KEY.test(value.trim())) throw new Error('Use a Differently project API key')
  return value.trim()
}

export function validateDifferentlyCpu(value: unknown): number {
  if (value === undefined) return 2
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 256) throw new Error('CPU must be a whole number from 1 to 256')
  return value
}

export function ttlToSeconds(value: string): number {
  const match = /^(\d+)(m|h|d|w)$/.exec(value)
  if (match === null) throw new Error('Idle deletion time must look like 30m, 24h, 7d, or 1w')
  const amount = Number(match[1])
  const unit = match[2] === 'm' ? 60 : match[2] === 'h' ? 3600 : match[2] === 'd' ? 86_400 : 604_800
  const seconds = amount * unit
  if (!Number.isSafeInteger(seconds) || seconds < 60) throw new Error('Idle deletion time must be at least 60 seconds')
  return seconds
}

function publicView(stored: StoredDifferentlySettings, apiKeyConfigured: boolean, images: string[]): DifferentlyPublicSettings {
  return {
    baseUrl: stored.baseUrl,
    image: stored.image,
    images,
    pool: stored.pool,
    projectId: stored.projectId,
    cpu: stored.cpu,
    apiKeyConfigured,
  }
}

/** Image addresses already present on this machine: sandbox defaults, saved Differently settings, and image env vars. */
async function configuredImageChoices(options: DifferentlyRuntimeOptions | undefined, env: NodeJS.ProcessEnv, storedImage: string): Promise<string[]> {
  const paths = pathsFrom(options, env)
  let fileImage: string | undefined
  try {
    const value = JSON.parse(await readFile(paths.defaults, 'utf8')) as unknown
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const image = (value as Record<string, unknown>).image
      if (typeof image === 'string') fileImage = image
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      if (error instanceof SyntaxError) throw new Error('Saved sandbox defaults are invalid JSON')
      throw error
    }
  }
  return differentlyImageChoices([
    fileImage,
    optionalEnv(env, 'DSH_BLAXEL_IMAGE'),
    storedImage,
    optionalEnv(env, 'DSH_DIFFERENTLY_IMAGE'),
  ])
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    if (error instanceof SyntaxError) throw new Error('Saved Differently settings are invalid JSON')
    throw error
  }
}

function storedFrom(value: unknown): StoredDifferentlySettings | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Saved Differently settings are invalid')
  const input = value as Record<string, unknown>
  const apiKey = typeof input.apiKey === 'string' && input.apiKey !== '' ? validateDifferentlyApiKey(input.apiKey) : ''
  return {
    baseUrl: input.baseUrl === undefined || input.baseUrl === '' ? '' : validateDifferentlyBaseUrl(input.baseUrl),
    image: input.image === undefined || input.image === '' ? '' : validateDifferentlyImage(input.image),
    pool: input.pool === undefined || input.pool === '' ? '' : validateDifferentlyPool(input.pool),
    projectId: input.projectId === undefined || input.projectId === '' ? '' : validateDifferentlyProjectId(input.projectId),
    apiKey,
    cpu: validateDifferentlyCpu(input.cpu),
  }
}

async function readSandboxEnvironment(path: string, env: NodeJS.ProcessEnv): Promise<SandboxEnvironment> {
  let parsed: Record<string, unknown> = {}
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      if (error instanceof SyntaxError) throw new Error('Saved sandbox defaults are invalid JSON')
      throw error
    }
  }
  const imageValue = optionalEnv(env, 'DSH_BLAXEL_IMAGE') ?? (typeof parsed.image === 'string' ? parsed.image : undefined)
  const image = imageValue === undefined ? undefined : validateDifferentlyImage(imageValue)
  const memoryValue = optionalEnv(env, 'DSH_BLAXEL_MEMORY')
  const memory = memoryValue !== undefined ? Number(memoryValue) : parsed.memory
  const memoryMiB = typeof memory === 'number' && Number.isInteger(memory) ? memory : 4096
  if (memoryMiB < MIN_SANDBOX_MEMORY || memoryMiB > 131_072) throw new Error('Memory must be a whole number from 512 to 131072 MB')
  const ttlValue = optionalEnv(env, 'DSH_BLAXEL_TTL') ?? (typeof parsed.ttl === 'string' && parsed.ttl !== '' ? parsed.ttl : DEFAULT_CLOUD_TTL)
  const regionValue = optionalEnv(env, 'DSH_BLAXEL_REGION') ?? (typeof parsed.region === 'string' ? parsed.region : undefined)
  const region = regionValue === undefined || regionValue.trim() === '' ? undefined : regionValue.trim()
  const keepAlive = parsed.keepAlive === false ? false : true
  return { ...(image === undefined ? {} : { image }), memoryMiB, ttl: ttlValue, ...(region === undefined ? {} : { region }), keepAlive }
}

export async function differentlyPublicStatus(options?: DifferentlyRuntimeOptions, env: NodeJS.ProcessEnv = process.env): Promise<DifferentlyPublicSettings> {
  const paths = pathsFrom(options, env)
  const stored = storedFrom(await readJson(paths.settings)) ?? { baseUrl: '', image: '', pool: '', projectId: '', apiKey: '', cpu: 2 }
  const sandbox = await readSandboxEnvironment(paths.defaults, env).catch(() => undefined)
  const baseUrl = optionalEnv(env, 'DSH_DIFFERENTLY_BASE_URL') ?? stored.baseUrl
  const image = optionalEnv(env, 'DSH_DIFFERENTLY_IMAGE') ?? (stored.image === '' ? sandbox?.image ?? '' : stored.image)
  const pool = effectivePool(env, stored.pool)
  const projectId = optionalEnv(env, 'DSH_DIFFERENTLY_PROJECT') ?? stored.projectId
  const apiKey = optionalEnv(env, 'DSH_DIFFERENTLY_API_KEY') ?? stored.apiKey
  const cpu = optionalEnv(env, 'DSH_DIFFERENTLY_CPU') === undefined ? stored.cpu : validateDifferentlyCpu(Number(env.DSH_DIFFERENTLY_CPU))
  const images = await configuredImageChoices(options, env, stored.image)
  return {
    baseUrl,
    image,
    images: differentlyImageChoices([...images, image]),
    pool,
    projectId,
    cpu,
    apiKeyConfigured: apiKey !== '',
  }
}

export async function saveDifferentlySettings(value: unknown, options?: DifferentlyRuntimeOptions, env: NodeJS.ProcessEnv = process.env): Promise<DifferentlyPublicSettings> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Differently settings must be an object')
  const input = value as Record<string, unknown>
  const paths = pathsFrom(options, env)
  const previous = storedFrom(await readJson(paths.settings))
  const apiKey = input.apiKey === undefined || input.apiKey === ''
    ? previous?.apiKey ?? ''
    : validateDifferentlyApiKey(input.apiKey)
  if (apiKey === '') throw new Error('A Differently project API key is required')
  const stored: StoredDifferentlySettings = {
    baseUrl: validateDifferentlyBaseUrl(input.baseUrl),
    image: validateDifferentlyImage(input.image),
    pool: validateDifferentlyPool(input.pool),
    projectId: validateDifferentlyProjectId(input.projectId),
    apiKey,
    cpu: validateDifferentlyCpu(input.cpu),
  }
  await mkdir(dirname(paths.settings), { recursive: true, mode: 0o700 })
  const temporary = `${paths.settings}.${String(process.pid)}.tmp`
  await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, paths.settings)
  return publicView(stored, true, await configuredImageChoices(options, env, stored.image))
}

/** Settings required to create a sandbox. Missing key fails here, before any host call. */
export async function requireDifferentlyRuntime(options?: DifferentlyRuntimeOptions, env: NodeJS.ProcessEnv = process.env): Promise<DifferentlyRuntimeConfig> {
  const paths = pathsFrom(options, env)
  const stored = storedFrom(await readJson(paths.settings)) ?? { baseUrl: '', image: '', pool: '', projectId: '', apiKey: '', cpu: 2 }
  const sandbox = await readSandboxEnvironment(paths.defaults, env)
  const baseUrl = optionalEnv(env, 'DSH_DIFFERENTLY_BASE_URL') ?? stored.baseUrl
  const apiKey = optionalEnv(env, 'DSH_DIFFERENTLY_API_KEY') ?? stored.apiKey
  const projectId = optionalEnv(env, 'DSH_DIFFERENTLY_PROJECT') ?? stored.projectId
  const image = optionalEnv(env, 'DSH_DIFFERENTLY_IMAGE') ?? (stored.image === '' ? sandbox.image ?? '' : stored.image)
  const pool = effectivePool(env, stored.pool)
  const cpu = optionalEnv(env, 'DSH_DIFFERENTLY_CPU') === undefined ? stored.cpu : validateDifferentlyCpu(Number(env.DSH_DIFFERENTLY_CPU))
  if (baseUrl === '') throw new DifferentlyConfigError('Differently address is not configured')
  if (apiKey === '') throw new DifferentlyConfigError('Differently project API key is not configured')
  if (projectId === '') throw new DifferentlyConfigError('Differently project id is not configured')
  if (image === '') throw new DifferentlyConfigError('Sandbox image is not configured')
  const requestedTtlSeconds = ttlToSeconds(sandbox.ttl)
  const ttlSeconds = Math.max(requestedTtlSeconds, MIN_DIFFERENTLY_CLOUD_TTL_SECONDS)
  return {
    baseUrl: validateDifferentlyBaseUrl(baseUrl),
    apiKey: validateDifferentlyApiKey(apiKey),
    projectId: validateDifferentlyProjectId(projectId),
    image: validateDifferentlyImage(image),
    pool: validateDifferentlyPool(pool),
    cpu,
    memoryMiB: sandbox.memoryMiB,
    ttl: ttlSeconds > requestedTtlSeconds ? DEFAULT_CLOUD_TTL : sandbox.ttl,
    ttlSeconds,
    ...(sandbox.region === undefined ? {} : { region: sandbox.region }),
    keepAlive: sandbox.keepAlive,
  }
}

/**
 * Body of POST /v1/sandboxes.
 * Differently has no image field. `template` is forwarded to the pool adapter
 * as the boot image when that name is not a registered template, so the
 * sandbox still comes up as the saved DSH image.
 */
export function differentlySandboxCreateBody(config: DifferentlyRuntimeConfig): {
  projectId: string
  template: string
  resources: { cpu: number; memoryMiB: number }
  placement: { allowedPools: string[]; regions?: string[] }
  ttlSeconds: number
  labels: { 'dsh.host': 'cloud' }
} {
  return {
    projectId: config.projectId,
    template: config.image,
    resources: { cpu: config.cpu, memoryMiB: config.memoryMiB },
    placement: {
      allowedPools: [config.pool],
      ...(config.region === undefined ? {} : { regions: [config.region] }),
    },
    ttlSeconds: config.ttlSeconds,
    labels: { 'dsh.host': 'cloud' },
  }
}
