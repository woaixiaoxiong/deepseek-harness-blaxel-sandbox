import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { writePrivateJson } from '../cloud/private-json.js'
import { defaultBindingStorePath } from '../session-runtime/binding-store.js'

/**
 * Durable Move-back receipt. On-disk field `sandboxName` is kept for
 * compatibility with existing 0.1.4 receipts; semantically it is the host name.
 */
export interface CloudReturnReceipt {
  sandboxName: string
  result: Record<string, unknown>
  continuation?: ReturnType<typeof createUserMessage>
}

/**
 * M6 foothold: async durable receipt store for explicit result return.
 * Directory name stays `blaxel-returns` so in-flight receipts remain recoverable.
 */
export class CloudResultReceiptStore {
  constructor(readonly directory = join(dirname(defaultBindingStorePath()), 'blaxel-returns')) {}

  pathFor(sessionId: string): string {
    return join(this.directory, createHash('sha256').update(sessionId).digest('hex') + '.json')
  }

  async save(sessionId: string, receipt: CloudReturnReceipt): Promise<void> {
    await writePrivateJson(this.pathFor(sessionId), receipt)
  }

  async load(sessionId: string): Promise<CloudReturnReceipt | undefined> {
    try {
      return JSON.parse(await readFile(this.pathFor(sessionId), 'utf8')) as CloudReturnReceipt
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
}

export function cloudResultReceiptStore(): CloudResultReceiptStore {
  return new CloudResultReceiptStore()
}
