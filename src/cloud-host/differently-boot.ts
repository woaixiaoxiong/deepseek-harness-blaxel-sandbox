import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { stringify } from 'yaml'
import type { CloudSeed } from '../cloud-guest.js'
import { CLOUD_ROOT } from '../cloud-guest.js'
import type { DifferentlyRuntimeConfig } from '../differently-settings.js'
import { baselineGit, baselineReason } from '../runtime/baseline.js'
import { resolveRuntimePaths, type RuntimePaths } from '../runtime/paths.js'
import { shellQuote } from '../shared/shell.js'
import { resolveTarExecutable, tarSpawnEnv } from '../web/workspace-snapshot.js'

const REQUIRED_RUNTIME_TOOLS = ['bash', 'base64', 'env', 'git', 'mkfifo', 'ps', 'rg', 'setsid', 'tar']

function runtimeToolPreparationCommand(): string {
  const required = REQUIRED_RUNTIME_TOOLS.join(' ')
  return [
    'if ! command -v rg >/dev/null 2>&1 || ! command -v ps >/dev/null 2>&1; then',
    'if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ripgrep procps;',
    'elif command -v apk >/dev/null 2>&1; then apk add --no-cache ripgrep procps >/dev/null;',
    'elif command -v dnf >/dev/null 2>&1; then dnf install -y -q ripgrep procps-ng;',
    'else echo "selected sandbox image cannot install required runtime tools" >&2; exit 127; fi;',
    'fi;',
    `for tool in ${required}; do command -v "$tool" >/dev/null 2>&1 || { echo "selected sandbox image is missing required tool: $tool" >&2; exit 127; }; done`,
  ].join(' ')
}
import {
  buildNpmCiCommand,
  buildPluginInstallCommand,
  buildRuntimeProbeCommand,
  computeCiStamp,
  computeRuntimeStamp,
  parseRuntimeInstallMode,
  type RuntimeInstallMode,
} from '../cloud/runtime-stamp.js'
import { DifferentlyApiError, SANDBOX_GONE_MESSAGE, type DifferentlyClient, type DifferentlyExecResult } from './differently-client.js'

const execFileAsync = promisify(execFile)
const packageRoot = fileURLToPath(new URL('../../', import.meta.url))
const DSH_VERSION = '0.1.2-rc.1'
const COMMIT_SHA = /^[0-9a-f]{40}$/
const BASELINE_REF = 'refs/dsh/original'

export const PREVIEW_PORT = 5173

async function packageArchive(): Promise<Buffer> {
  const temp = await mkdtemp(join(tmpdir(), 'dsh-cloud-package-'))
  try {
    const archive = join(temp, 'plugin.tgz')
    await mkdir(join(temp, 'package'))
    for (const name of ['package.json', 'dist', 'patches', 'cordis.patch.yml', 'cloud.patch.yml']) {
      await cp(join(packageRoot, name), join(temp, 'package', name), { recursive: true })
    }
    const { command } = await resolveTarExecutable()
    await execFileAsync(command, ['-czf', 'plugin.tgz', 'package'], {
      cwd: temp,
      env: tarSpawnEnv(command),
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
    const bytes = await readFile(archive)
    if (bytes.length > 32 * 1024 * 1024) throw new Error('The cloud runtime package exceeds 32 MiB')
    return bytes
  } finally { await rm(temp, { recursive: true, force: true }) }
}

function gone(error: unknown): boolean {
  return error instanceof DifferentlyApiError && (error.status === 404 || error.code === 'not_found')
}

async function execOrThrow(client: DifferentlyClient, id: string, command: string, cwd: string, timeoutSeconds = 120): Promise<DifferentlyExecResult> {
  try {
    return await client.exec(id, command, { cwd, timeoutSeconds })
  } catch (error) {
    if (gone(error)) throw new Error(SANDBOX_GONE_MESSAGE)
    throw error
  }
}

/** Upload the worktree archive and create the divergence baseline. Returns the baseline commit. */
export async function prepareDifferentlyWorkspace(
  client: DifferentlyClient,
  sandboxId: string,
  archivePath: string,
  sourceRoot: string,
  remoteCwd: string,
): Promise<string> {
  const paths = resolveRuntimePaths({ cwd: remoteCwd, workspaceRoot: '/workspace', sourceRoot })
  const remoteArchive = posix.join(paths.runtimeRoot, 'workspace.tar.gz')
  await execOrThrow(client, sandboxId, `umask 077; mkdir -p ${shellQuote(paths.workspaceRoot)} ${shellQuote(paths.cwd)} ${shellQuote(paths.runtimeRoot)}`, paths.workspaceRoot, 30)
  await client.writeFile(sandboxId, remoteArchive, new Uint8Array(await readFile(archivePath)))
  const extracted = await execOrThrow(client, sandboxId, [
    `tar --exclude='.dsh-blaxel' --exclude='.dsh-blaxel/**' -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(paths.workspaceRoot)}`,
    `rm -f -- ${shellQuote(remoteArchive)}`,
  ].join(' && '), paths.workspaceRoot, 120)
  if (extracted.exitCode !== 0) throw new Error(`Could not restore the Git worktree: ${extracted.stderr || extracted.stdout || 'extract failed'}`)
  const protectedRoot = await execOrThrow(client, sandboxId, `test -d ${shellQuote(paths.runtimeRoot)} && ! test -L ${shellQuote(paths.runtimeRoot)} && chmod 700 -- ${shellQuote(paths.runtimeRoot)}`, paths.cwd, 20)
  if (protectedRoot.exitCode !== 0) throw new Error('Could not prepare the sandbox runtime directory')
  const tools = await execOrThrow(client, sandboxId, runtimeToolPreparationCommand(), paths.cwd, 180)
  if (tools.exitCode !== 0) throw new Error(`The sandbox image is not ready for DSH tools: ${tools.stderr || tools.stdout || 'tool check failed'}`)
  return await createBaseline(client, sandboxId, paths)
}

async function createBaseline(client: DifferentlyClient, sandboxId: string, paths: RuntimePaths): Promise<string> {
  const gitDir = `${paths.runtimeRoot}/baseline.git`
  const pair = baselineGit(paths)
  const pointer = shellQuote(`${paths.workspaceRoot}/.git`)
  const command = [
    `git init --quiet --bare ${shellQuote(gitDir)}`,
    `git --git-dir=${shellQuote(gitDir)} config core.bare false`,
    `git --git-dir=${shellQuote(gitDir)} config core.worktree ${shellQuote(paths.workspaceRoot)}`,
    `{ test -d ${pointer} || printf 'gitdir: %s\\n' ${shellQuote(gitDir)} > ${pointer}; }`,
    `mkdir -p ${shellQuote(`${gitDir}/info`)}`,
    `printf '%s\\n' '/.dsh-blaxel/' '.dsh-*.tmp/' > ${shellQuote(`${gitDir}/info/exclude`)}`,
    `${pair} add -A`,
    `${pair} -c user.name=dsh-blaxel -c user.email=dsh-blaxel@localhost commit --quiet --allow-empty -m baseline`,
    `${pair} update-ref ${shellQuote(BASELINE_REF)} HEAD`,
    `${pair} rev-parse --verify ${shellQuote(`${BASELINE_REF}^{commit}`)}`,
  ].join(' && ')
  const result = await execOrThrow(client, sandboxId, command, paths.workspaceRoot, 120)
  const commit = result.stdout.trim()
  if (result.exitCode !== 0 || !COMMIT_SHA.test(commit)) {
    throw new Error(baselineReason(result.stderr || result.stdout || 'git did not print a commit'))
  }
  return commit
}

/** Boot the same in-sandbox `dsh web` on port 5173. The guest program is unchanged. */
export async function bootDifferentlyGuest(
  client: DifferentlyClient,
  sandboxId: string,
  seed: Omit<CloudSeed, 'previewOrigin'>,
  settings: Record<string, unknown>,
  env: Record<string, string>,
  config: DifferentlyRuntimeConfig,
  archive: () => Promise<Uint8Array> = async () => new Uint8Array(await packageArchive()),
  /** Reuse a preview URL already exposed for this sandbox (avoids a second POST /ports). */
  previewUrl?: string,
): Promise<{ url: string }> {
  const preview = previewUrl === undefined
    ? await client.exposePort(sandboxId, PREVIEW_PORT)
    : { port: PREVIEW_PORT, url: previewUrl }
  let origin: string
  try { origin = new URL(preview.url).origin } catch { throw new Error('Differently did not provide an address for port 5173') }
  if (!preview.url.startsWith('https://')) throw new Error('Differently did not provide an https address for port 5173')
  const browserExpires = Date.now() + 24 * 60 * 60 * 1000
  const browserToken = randomBytes(32).toString('hex')
  const attempt = randomUUID().slice(0, 8)
  const init = await execOrThrow(client, sandboxId, `umask 077; mkdir -p ${CLOUD_ROOT}/runtime ${CLOUD_ROOT}/home/profiles/web; test -f ${CLOUD_ROOT}/seed.json && printf seeded`, '/workspace', 20)
  if (init.exitCode !== 0 && init.exitCode !== 1) throw new Error('Could not prepare the cloud host directory')
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/plugin.tgz`, await archive())
  if (init.exitCode === 1) await client.writeFile(sandboxId, `${CLOUD_ROOT}/seed.json`, JSON.stringify({ ...seed, previewOrigin: origin }))
  const sandboxView = {
    image: config.image,
    memory: config.memoryMiB,
    ttl: config.ttl,
    keepAlive: config.keepAlive,
    ...(config.region === undefined ? {} : { region: config.region }),
  }
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/sandbox-view.json`, JSON.stringify(sandboxView))
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/home/settings.yaml`, stringify(settings))
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/npmrc`, '')
  const manifestSource = await readFile(join(packageRoot, 'runtime', 'package.json'), 'utf8')
  const lockfileSource = await readFile(join(packageRoot, 'runtime', 'package-lock.json'), 'utf8')
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/runtime/package.json`, manifestSource)
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/runtime/package-lock.json`, lockfileSource)
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/home/profiles/web/package.json`, JSON.stringify({ name: 'dsh-cloud-session', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }))
  await client.writeFile(sandboxId, `${CLOUD_ROOT}/home/profiles/web/cordis.patch.yml`, (await readFile(join(packageRoot, 'cloud.patch.yml'), 'utf8'))
    .replaceAll('__DSH_PREVIEW_HOST__', new URL(origin).host)
    .replaceAll('__DSH_PLUGIN_ROOT__', `${CLOUD_ROOT}/runtime/node_modules/@blaxel/dsh-sandbox`))
  const npmFlags = `--ignore-scripts --userconfig=${CLOUD_ROOT}/npmrc --globalconfig=/dev/null --no-audit --no-fund --omit=dev`
  const pluginVersion = (JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as { version: string }).version
  const scriptOptions = {
    cloudRoot: CLOUD_ROOT,
    dshVersion: DSH_VERSION,
    ciStamp: computeCiStamp(manifestSource, lockfileSource),
    runtimeStamp: computeRuntimeStamp(manifestSource, lockfileSource, pluginVersion),
    npmFlags,
    pluginTarball: `${CLOUD_ROOT}/plugin.tgz`,
  }
  const mode = await installRuntime(client, sandboxId, attempt, scriptOptions)
  if (mode === undefined) throw new Error('The pinned DeepSeek Harness cloud runtime could not be installed; your local conversation is intact')
  const started = await client.exec(sandboxId, [
    `cd ${shellQuote(seed.session.meta.cwd ?? '/workspace')}`,
    `setsid node ${CLOUD_ROOT}/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js web --no-open --port ${String(PREVIEW_PORT)} >> ${CLOUD_ROOT}/dsh-web.log 2>&1 < /dev/null &`,
    `echo $! > ${CLOUD_ROOT}/dsh-web.pid`,
    'printf started',
  ].join('\n'), {
    cwd: seed.session.meta.cwd ?? '/workspace',
    timeoutSeconds: 20,
    env: {
      ...env,
      DSH_HOME: `${CLOUD_ROOT}/home`,
      DSH_BLAXEL_PREVIEW_ORIGIN: origin,
      DSH_BLAXEL_BROWSER_TOKEN: browserToken,
      DSH_BLAXEL_BROWSER_EXPIRES: String(browserExpires),
      DSH_BLAXEL_SANDBOX_NAME: seed.sandboxName,
      DSH_BLAXEL_WORKSPACE_NAME: seed.workspace,
    },
  })
  if (started.exitCode !== 0 || !started.stdout.includes('started')) throw new Error('The cloud host did not start. Retry cloud setup; your conversation and sandbox files were retained')
  const ready = await execOrThrow(client, sandboxId, `node -e 'const net=require("node:net");const end=Date.now()+60000;function probe(){const s=net.connect(${String(PREVIEW_PORT)},"127.0.0.1",()=>{s.destroy();process.exit(0)});s.on("error",()=>{s.destroy();if(Date.now()>end)process.exit(1);setTimeout(probe,500)})}probe()'`, '/workspace', 70)
  if (ready.exitCode !== 0) throw new Error('The cloud host did not start. Retry cloud setup; your conversation and sandbox files were retained')
  return { url: preview.url }
}

async function installRuntime(
  client: DifferentlyClient,
  sandboxId: string,
  attempt: string,
  scriptOptions: Parameters<typeof buildRuntimeProbeCommand>[0],
): Promise<RuntimeInstallMode | undefined> {
  const probe = await execOrThrow(client, sandboxId, buildRuntimeProbeCommand(scriptOptions), CLOUD_ROOT, 30)
  if (probe.exitCode !== 0) return undefined
  const mode = parseRuntimeInstallMode(probe.stdout) ?? 'needs_ci'
  if (mode === 'reused') return 'reused'
  if (mode === 'needs_ci') {
    const ci = await execOrThrow(client, sandboxId, buildNpmCiCommand(scriptOptions), CLOUD_ROOT, 300)
    if (ci.exitCode !== 0) return undefined
  }
  const plugin = await execOrThrow(client, sandboxId, buildPluginInstallCommand(scriptOptions), CLOUD_ROOT, 300)
  if (plugin.exitCode !== 0) return undefined
  return mode
}

export async function differentlyGuestRunning(client: DifferentlyClient, sandboxId: string): Promise<boolean> {
  try {
    const result = await client.exec(sandboxId, `if [ -f ${CLOUD_ROOT}/dsh-web.pid ] && kill -0 "$(cat ${CLOUD_ROOT}/dsh-web.pid)" 2>/dev/null; then printf running; else printf stopped; fi`, { cwd: '/workspace', timeoutSeconds: 20 })
    return result.exitCode === 0 && result.stdout.includes('running')
  } catch (error) {
    if (gone(error)) throw new Error(SANDBOX_GONE_MESSAGE)
    throw error
  }
}
