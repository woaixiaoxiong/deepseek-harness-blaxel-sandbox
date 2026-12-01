import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import type { ConflictDetails, ConflictResolution } from './api.js'
import { conflictChoiceLabel, conflictResolverIntro, displayRecoveryPath, type ConflictChoice } from './conflict-ux.js'

const button: CSSProperties = {
  background: 'transparent',
  border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28))',
  borderRadius: 6,
  color: 'inherit',
  cursor: 'pointer',
  font: 'inherit',
  fontWeight: 600,
  padding: '5px 8px',
  whiteSpace: 'nowrap',
}

const primary: CSSProperties = {
  ...button,
  background: 'var(--dsw-alias-button-primary-fill, #316fea)',
  borderColor: 'var(--dsw-alias-button-primary-fill, #316fea)',
  color: 'var(--dsw-alias-label-primary-foreground, #fff)',
}

const muted: CSSProperties = { color: 'var(--dsw-alias-label-secondary, #aaa)', fontSize: 12, lineHeight: 1.5 }

function buildResolutions(
  files: ConflictDetails['files'],
  choices: Record<string, ConflictChoice>,
  edits: Record<string, string>,
): ConflictResolution[] {
  return files.map(file => {
    const action = choices[file.path] ?? 'local'
    if (action === 'content') return { path: file.path, action, content: edits[file.path] ?? '' }
    return { path: file.path, action }
  })
}

function RecoveryPathRow(props: { recoveryPath: string }): ReactNode {
  const display = displayRecoveryPath(props.recoveryPath)
  const [copied, setCopied] = useState(false)
  return <div style={{ alignItems: 'flex-start', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
    <p style={{ ...muted, margin: 0 }}>
      Recovery patch: <code style={{ overflowWrap: 'anywhere' }} title={props.recoveryPath}>{display}</code>
    </p>
    <button
      type="button"
      style={button}
      aria-label="Copy recovery patch path"
      onClick={() => {
        void navigator.clipboard.writeText(props.recoveryPath).then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        }).catch(() => {
          setCopied(false)
        })
      }}
    >{copied ? 'Copied' : 'Copy path'}</button>
  </div>
}

/** Fail-closed conflict UI embedded in the confirm dialog; choices stream out via onChange. */
export function BlaxelConflictResolver(props: {
  conflict: ConflictDetails
  onChange: (resolutions: ConflictResolution[]) => void
}): ReactNode {
  const files = props.conflict.files
  const [active, setActive] = useState(files[0]?.path ?? '')
  const [choices, setChoices] = useState<Record<string, ConflictChoice>>(() => Object.fromEntries(files.map(file => [file.path, 'local' as ConflictChoice])))
  const [edits, setEdits] = useState<Record<string, string>>(() => Object.fromEntries(files.map(file => [file.path, file.local ?? file.remote ?? ''])))
  const current = useMemo(() => files.find(file => file.path === active) ?? files[0], [active, files])

  useEffect(() => {
    props.onChange(buildResolutions(files, choices, edits))
  }, [choices, edits, files])

  if (files.length === 0) {
    return <section aria-label="Conflict resolver" style={{ display: 'grid', gap: 12 }}>
      <p style={muted}>{conflictResolverIntro(0)}</p>
      {props.conflict.message.trim() === '' ? null : <p style={muted}>{props.conflict.message}</p>}
      <RecoveryPathRow recoveryPath={props.conflict.recoveryPath} />
    </section>
  }

  return <section aria-label="Conflict resolver" style={{ display: 'grid', gap: 12 }}>
    <p style={muted}>{conflictResolverIntro(files.length)}</p>
    <RecoveryPathRow recoveryPath={props.conflict.recoveryPath} />
    <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'minmax(140px, 0.35fr) minmax(0, 1fr)' }}>
      <ul style={{ listStyle: 'none', margin: 0, maxHeight: '42vh', overflow: 'auto', padding: 0 }}>
        {files.map(file => <li key={file.path}>
          <button
            type="button"
            style={{
              ...button,
              background: file.path === current?.path ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #6da7ff) 14%, transparent)' : 'transparent',
              display: 'block',
              marginBottom: 6,
              textAlign: 'left',
              whiteSpace: 'normal',
              width: '100%',
            }}
            onClick={() => setActive(file.path)}
          >
            <code style={{ overflowWrap: 'anywhere' }}>{file.path}</code>
            <div style={{ ...muted, marginTop: 2 }}>{conflictChoiceLabel(choices[file.path])}</div>
          </button>
        </li>)}
      </ul>
      {current === undefined ? null : <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <button type="button" style={choices[current.path] === 'local' ? primary : button} onClick={() => setChoices({ ...choices, [current.path]: 'local' })}>Keep local</button>
          <button type="button" style={choices[current.path] === 'remote' ? primary : button} onClick={() => setChoices({ ...choices, [current.path]: 'remote' })}>Keep remote</button>
          <button type="button" style={choices[current.path] === 'content' ? primary : button} disabled={current.binary === true} onClick={() => setChoices({ ...choices, [current.path]: 'content' })}>Manual merge</button>
        </div>
        {current.binary === true ? <p style={muted}>This path looks binary or incomplete on one side. Prefer Keep local / Keep remote, or merge offline using the recovery patch.</p> : null}
        <div style={{ display: 'grid', gap: 8, gridTemplateColumns: '1fr 1fr' }}>
          <label style={{ display: 'grid', gap: 4, minWidth: 0 }}>
            <span style={{ fontWeight: 600 }}>Local</span>
            <pre style={{ background: 'var(--dsw-alias-bg-base, #151517)', border: '1px solid var(--dsw-alias-border-l2, #444)', borderRadius: 8, fontSize: 12, maxHeight: '28vh', margin: 0, overflow: 'auto', padding: 10, whiteSpace: 'pre-wrap' }}>{current.local ?? '⟨missing⟩'}</pre>
          </label>
          <label style={{ display: 'grid', gap: 4, minWidth: 0 }}>
            <span style={{ fontWeight: 600 }}>Remote</span>
            <pre style={{ background: 'var(--dsw-alias-bg-base, #151517)', border: '1px solid var(--dsw-alias-border-l2, #444)', borderRadius: 8, fontSize: 12, maxHeight: '28vh', margin: 0, overflow: 'auto', padding: 10, whiteSpace: 'pre-wrap' }}>{current.remote ?? '⟨missing or unread⟩'}</pre>
          </label>
        </div>
        {choices[current.path] === 'content' ? <label style={{ display: 'grid', gap: 4 }}>
          <span style={{ fontWeight: 600 }}>Merged result</span>
          <textarea
            aria-label={`Merged content for ${current.path}`}
            style={{ background: 'var(--dsw-alias-bg-layer-2, #171717)', border: '1px solid var(--dsw-alias-border-l3, #444)', borderRadius: 8, color: 'inherit', font: 'inherit', fontFamily: 'monospace', fontSize: 12, minHeight: 140, padding: 10 }}
            value={edits[current.path] ?? ''}
            onChange={event => setEdits({ ...edits, [current.path]: event.target.value })}
          />
        </label> : null}
      </div>}
    </div>
  </section>
}
