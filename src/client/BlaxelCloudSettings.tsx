import type { ReactNode } from 'react'
import type { CloudSandboxView, RuntimeMode } from './api.js'

const LOCAL_SETTINGS = 'http://127.0.0.1:3080'

const card: { background: string; border: string; borderRadius: number; marginBottom: number; maxWidth: number; padding: string } = {
  background: 'var(--dsw-alias-bg-layer-1, #1f1f1f)',
  border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.18))',
  borderRadius: 10,
  marginBottom: 12,
  maxWidth: 680,
  padding: '16px 18px',
}

const muted: { color: string; fontSize: number; lineHeight: number } = {
  color: 'var(--dsw-alias-label-secondary, #aaa)',
  fontSize: 12,
  lineHeight: 1.5,
}

const TTL_LABELS: Record<string, string> = {
  '30m': '30 minutes',
  '1h': '1 hour',
  '4h': '4 hours',
  '8h': '8 hours',
  '24h': '24 hours',
  '3d': '3 days',
  '7d': '7 days',
  '30d': '30 days',
}

export function ttlDisplayLabel(ttl: string | undefined): string {
  if (ttl === undefined || ttl === '') return '1 hour'
  return TTL_LABELS[ttl] ?? ttl
}

export function memoryDisplayLabel(mb: number): string {
  return mb < 1024 ? `${String(mb)} MB` : `${String(mb / 1024)} GB`
}

function sandboxRows(sandbox: CloudSandboxView): Array<{ label: string; value: string }> {
  return [
    { label: 'Sandbox image', value: sandbox.image },
    { label: 'Region', value: sandbox.region === undefined || sandbox.region === '' ? 'Automatic' : sandbox.region },
    { label: 'Maximum lifetime', value: ttlDisplayLabel(sandbox.ttl) },
    { label: 'Memory', value: memoryDisplayLabel(sandbox.memory) },
    { label: 'Keep cloud host active', value: sandbox.keepAlive ? 'On' : 'Off' },
  ]
}

export function BlaxelCloudSettings(props: { mode: Extract<RuntimeMode, { mode: 'cloud' }> }): ReactNode {
  const sandbox = props.mode.sandbox
  return <div data-blaxel-settings data-blaxel-cloud-settings style={{ color: 'var(--dsw-alias-label-primary, #eee)', maxWidth: 720, paddingBottom: 28 }}>
    <h2 style={{ fontSize: 18, margin: '0 0 5px' }}>Blaxel</h2>
    <p style={{ ...muted, fontSize: 13, margin: '0 0 18px' }}>
      This cloud preview is read-only. Change sandbox defaults in local DSH Settings at {LOCAL_SETTINGS}.
    </p>
    <section style={card}>
      <div style={{ marginBottom: 13 }}>
        <h3 style={{ fontSize: 14, margin: 0 }}>Current sandbox</h3>
        <div style={{ ...muted, marginTop: 3 }}>
          Image, region, lifetime, memory, and Keep cloud host active for this session.
          {props.mode.localOrigin === LOCAL_SETTINGS ? '' : ` This session originated at ${props.mode.localOrigin}.`}
        </div>
      </div>
      {sandbox === undefined
        ? <p style={{ ...muted, margin: 0 }}>This session started before config display. Open local DSH Settings at {LOCAL_SETTINGS} to change defaults, then Move again to see them here.</p>
        : <dl style={{ display: 'grid', gap: 12, margin: 0 }}>{sandboxRows(sandbox).map(row =>
          <div key={row.label}><dt style={{ fontSize: 12, fontWeight: 600 }}>{row.label}</dt><dd style={{ ...muted, fontSize: 13, color: 'var(--dsw-alias-label-primary, #eee)', margin: '4px 0 0' }}>{row.value}</dd></div>
        )}</dl>}
    </section>
  </div>
}
