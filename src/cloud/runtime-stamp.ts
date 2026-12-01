/**
 * Lockfile/plugin stamp helpers for cloud-host npm install reuse.
 * Pure (no Blaxel SDK): keeps Core-facing seams free of host types.
 */
import { createHash } from 'node:crypto'

/** Written after a successful `npm ci` of the locked runtime tree. */
export const RUNTIME_CI_STAMP_FILE = '.dsh-runtime-ci-stamp'
/** Written after the plugin tarball is installed on top of a matching ci stamp. */
export const RUNTIME_STAMP_FILE = '.dsh-runtime-stamp'

export type RuntimeInstallMode = 'reused' | 'plugin_only' | 'needs_ci'

export function computeCiStamp(manifestSource: string, lockfileSource: string): string {
  return createHash('sha256').update(manifestSource).update(lockfileSource).digest('hex').slice(0, 16)
}

/** Full ready stamp: locked runtime inputs + plugin package version. */
export function computeRuntimeStamp(manifestSource: string, lockfileSource: string, pluginVersion: string): string {
  return createHash('sha256')
    .update(manifestSource)
    .update(lockfileSource)
    .update('\0')
    .update(pluginVersion)
    .digest('hex')
    .slice(0, 16)
}

export function parseRuntimeInstallMode(stdout: string | undefined): RuntimeInstallMode | undefined {
  if (typeof stdout !== 'string') return undefined
  if (/\breused\b/.test(stdout)) return 'reused'
  if (/\bplugin_only\b/.test(stdout)) return 'plugin_only'
  if (/\bneeds_ci\b/.test(stdout)) return 'needs_ci'
  // Legacy hot-reuse path from #5 still prints only "reused" / "installed".
  if (/\binstalled\b/.test(stdout)) return 'needs_ci'
  return undefined
}

export interface RuntimeInstallScriptOptions {
  cloudRoot: string
  dshVersion: string
  ciStamp: string
  runtimeStamp: string
  npmFlags: string
  pluginTarball: string
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** Probe which install work remains; does not mutate the tree except when fully reusable (symlink only). */
export function buildRuntimeProbeCommand(options: RuntimeInstallScriptOptions): string {
  const { cloudRoot, dshVersion, ciStamp, runtimeStamp } = options
  const runtime = `${cloudRoot}/runtime`
  return [
    `cd ${runtime}`,
    `DSH_VER=$(node -p "try{require('./node_modules/@deepseek-ai/dsh/package.json').version}catch(e){''}" 2>/dev/null || true)`,
    `if [ -f ${RUNTIME_STAMP_FILE} ] && [ "$(cat ${RUNTIME_STAMP_FILE} 2>/dev/null)" = ${shellQuote(runtimeStamp)} ] `
      + `&& [ -d node_modules/@deepseek-ai/dsh ] && [ -d node_modules/@blaxel/dsh-sandbox ] `
      + `&& [ "$DSH_VER" = ${shellQuote(dshVersion)} ]; then`,
    `  ln -sfn ${runtime}/node_modules ${cloudRoot}/home/profiles/web/node_modules`,
    '  printf reused',
    `elif [ -f ${RUNTIME_CI_STAMP_FILE} ] && [ "$(cat ${RUNTIME_CI_STAMP_FILE} 2>/dev/null)" = ${shellQuote(ciStamp)} ] `
      + `&& [ -d node_modules/@deepseek-ai/dsh ] && [ "$DSH_VER" = ${shellQuote(dshVersion)} ]; then`,
    '  printf plugin_only',
    'else',
    '  printf needs_ci',
    'fi',
  ].join('\n')
}

/** Cold / stamp-miss path: install the locked runtime only and record the ci stamp. */
export function buildNpmCiCommand(options: RuntimeInstallScriptOptions): string {
  const { cloudRoot, dshVersion, ciStamp, npmFlags } = options
  const runtime = `${cloudRoot}/runtime`
  return [
    `cd ${runtime}`,
    `npm ci ${npmFlags}`,
    `test "$(node -p "require('./node_modules/@deepseek-ai/dsh/package.json').version")" = ${shellQuote(dshVersion)}`,
    `printf %s ${shellQuote(ciStamp)} > ${RUNTIME_CI_STAMP_FILE}`,
    'printf ci_ok',
  ].join('\n')
}

/** Install the plugin tarball on an existing (or just-built) ci tree; write the full ready stamp. */
export function buildPluginInstallCommand(options: RuntimeInstallScriptOptions): string {
  const { cloudRoot, ciStamp, runtimeStamp, npmFlags, pluginTarball } = options
  const runtime = `${cloudRoot}/runtime`
  return [
    `cd ${runtime}`,
    `npm install ${npmFlags} ${pluginTarball}`,
    `test -d node_modules/@blaxel/dsh-sandbox`,
    `ln -sfn ${runtime}/node_modules ${cloudRoot}/home/profiles/web/node_modules`,
    // Refresh both stamps so a plugin-only retry after a failed plugin install still keys on the same ci tree.
    `printf %s ${shellQuote(ciStamp)} > ${RUNTIME_CI_STAMP_FILE}`,
    `printf %s ${shellQuote(runtimeStamp)} > ${RUNTIME_STAMP_FILE}`,
    'printf plugin_ok',
  ].join('\n')
}
