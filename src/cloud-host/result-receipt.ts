import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PrivateJsonRecordStore } from '../cloud/private-json-store.js'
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

const RECEIPT_DIR = 'cloud-returns'
const LEGACY_RECEIPT_DIR = 'blaxel-returns'

function siblingDir(name: string): string {
  return join(dirname(defaultBindingStorePath()), name)
}

/**
 * M6: async durable receipt store for explicit result return.
 * New writes go to vendor-neutral `cloud-returns`; loads dual-read the legacy
 * `blaxel-returns` directory so in-flight 0.1.4 receipts remain recoverable.
 */
export class CloudResultReceiptStore {
  private readonly primary: PrivateJsonRecordStore
  private readonly legacy: PrivateJsonRecordStore

  constructor(
    directory = siblingDir(RECEIPT_DIR),
    legacyDirectory = siblingDir(LEGACY_RECEIPT_DIR),
  ) {
    this.primary = new PrivateJsonRecordStore(directory)
    this.legacy = new PrivateJsonRecordStore(legacyDirectory)
  }

  get directory(): string {
    return this.primary.directory
  }

  pathFor(sessionId: string): string {
    return this.primary.pathFor(sessionId)
  }

  async save(sessionId: string, receipt: CloudReturnReceipt): Promise<void> {
    await this.primary.save(sessionId, receipt)
    // Idempotent overwrite of the primary path; drop any legacy twin afterward.
    await this.legacy.clear(sessionId)
  }

  async load(sessionId: string): Promise<CloudReturnReceipt | undefined> {
    return (await this.primary.load<CloudReturnReceipt>(sessionId))
      ?? (await this.legacy.load<CloudReturnReceipt>(sessionId))
  }

  async clear(sessionId: string): Promise<void> {
    await Promise.all([this.primary.clear(sessionId), this.legacy.clear(sessionId)])
  }
}

export function cloudResultReceiptStore(): CloudResultReceiptStore {
  return new CloudResultReceiptStore()
}
