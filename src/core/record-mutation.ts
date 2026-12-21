import { evidenceState, type MessageRecord } from "./model.js"
import { ConflictError, type Store } from "../store/types.js"
import { reportWrittenRecord } from "../logging/outcome-line.js"

/** How often a guarded write is tried before the conflict is reported. */
const MAX_ATTEMPTS = 5

/**
 * Change a message record under concurrency.
 *
 * The record of a session is written by every writer of that session: the path of a write
 * call, the validation, the answer, the state of a request. Those writers can run in
 * parallel, and a plain read-modify-write loses the change of the writer that read the
 * record first - the record then holds fewer paths than the session wrote, and a commit of
 * those paths is refused by the gate as unapproved.
 *
 * The change is therefore applied to the freshest record and written under the revision it
 * was read at: when another writer landed in between, the write is refused and the change is
 * merged into the record as it is now.
 *
 * The mutation must be idempotent - it is applied again to the fresh record after a conflict.
 */
export async function mutateMessageRecord(
  store: Store,
  id: string,
  mutate: (record: MessageRecord) => boolean,
): Promise<MessageRecord | undefined> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const doc = await store.getMessage(id)
    if (!doc) return undefined
    const record = doc.value
    if (!mutate(record)) return record
    record.state = evidenceState(record)
    record.updatedAt = new Date().toISOString()
    try {
      await store.putMessageIfMatch(record, doc.rev)
      reportWrittenRecord(record.id)
      return record
    } catch (err) {
      // Another writer landed first: read the record again and merge the change into it.
      if (err instanceof ConflictError) continue
      throw err
    }
  }
  throw new Error(`The record ${id} changed ${MAX_ATTEMPTS} times while it was written.`)
}
