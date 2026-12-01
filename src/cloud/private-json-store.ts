import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writePrivateJson } from './private-json.js'

/**
 * Shared durable JSON record store (receipt / draft style): one hashed file
 * per id, atomic write via `writePrivateJson`, ENOENT → undefined.
 */
export class PrivateJsonRecordStore {
  constructor(readonly directory: string) {}

  pathFor(id: string): string {
    return join(this.directory, createHash('sha256').update(id).digest('hex') + '.json')
  }

  async save(id: string, value: unknown): Promise<void> {
    await writePrivateJson(this.pathFor(id), value)
  }

  async load<T = unknown>(id: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(this.pathFor(id), 'utf8')) as T
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  async clear(id: string): Promise<void> {
    await rm(this.pathFor(id), { force: true })
  }
}
