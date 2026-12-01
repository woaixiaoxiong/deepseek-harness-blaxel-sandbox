import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CloudResultReceiptStore } from '../src/cloud-host/result-receipt.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

function receiptFile(directory: string, sessionId: string): string {
  return join(directory, createHash('sha256').update(sessionId).digest('hex') + '.json')
}

describe('CloudResultReceiptStore', () => {
  it('saves and loads a durable return receipt under cloud-returns', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-receipt-'))
    directories.push(directory)
    const store = new CloudResultReceiptStore(directory, join(directory, 'legacy'))
    await expect(store.load('session-a')).resolves.toBeUndefined()
    const receipt = { sandboxName: 'dsh-host-1', result: { importedEvents: 2, repoRoot: '/repo' } }
    await store.save('session-a', receipt)
    await expect(store.load('session-a')).resolves.toEqual(receipt)
    expect(store.pathFor('session-a')).toContain(directory)
    expect(store.pathFor('session-a')).not.toBe(store.pathFor('session-b'))
    expect(JSON.parse(await readFile(receiptFile(directory, 'session-a'), 'utf8'))).toEqual(receipt)
  })

  it('dual-reads a legacy blaxel-returns receipt and migrates on save', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-receipt-dual-'))
    directories.push(root)
    const primary = join(root, 'cloud-returns')
    const legacy = join(root, 'blaxel-returns')
    await mkdir(legacy, { recursive: true })
    const receipt = { sandboxName: 'legacy-host', result: { importedEvents: 1 } }
    await writeFile(receiptFile(legacy, 'session-a'), JSON.stringify(receipt))
    const store = new CloudResultReceiptStore(primary, legacy)
    await expect(store.load('session-a')).resolves.toEqual(receipt)
    const next = { sandboxName: 'legacy-host', result: { importedEvents: 1, retried: true } }
    await store.save('session-a', next)
    await expect(store.load('session-a')).resolves.toEqual(next)
    await expect(readFile(receiptFile(primary, 'session-a'), 'utf8')).resolves.toContain('retried')
    await expect(readFile(receiptFile(legacy, 'session-a'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('is idempotent across repeated saves of the same receipt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-receipt-idem-'))
    directories.push(directory)
    const store = new CloudResultReceiptStore(directory, join(directory, 'legacy'))
    const receipt = { sandboxName: 'dsh-host-1', result: { importedEvents: 3 } }
    await store.save('session-a', receipt)
    await store.save('session-a', receipt)
    await expect(store.load('session-a')).resolves.toEqual(receipt)
  })

  it('clears both primary and legacy paths after successful teardown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-receipt-clear-'))
    directories.push(root)
    const primary = join(root, 'cloud-returns')
    const legacy = join(root, 'blaxel-returns')
    await mkdir(legacy, { recursive: true })
    const store = new CloudResultReceiptStore(primary, legacy)
    await store.save('session-a', { sandboxName: 'host', result: { ok: true } })
    await writeFile(receiptFile(legacy, 'session-b'), JSON.stringify({ sandboxName: 'host', result: {} }))
    await store.clear('session-a')
    await store.clear('session-b')
    await expect(store.load('session-a')).resolves.toBeUndefined()
    await expect(store.load('session-b')).resolves.toBeUndefined()
  })
})
