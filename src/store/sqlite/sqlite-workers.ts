import type { WorkerStatus } from "../../core/worker-status.js"
import { assertWorkerStatusSchema, type StoredDoc } from "../types.js"
import type { DocumentTable } from "./document-table.js"
import { listRecords, readRecord, writeRecord } from "./records.js"
import { KIND_WORKER } from "./schema.js"

/** Persist one external worker status heartbeat into SQLite. */
export function putSqliteWorkerStatus(table: DocumentTable, worker: WorkerStatus): WorkerStatus {
  assertWorkerStatusSchema(worker, worker.id)
  return writeRecord(table, KIND_WORKER, worker.id, worker, {
    state: worker.state,
    stamp: worker.heartbeatAt,
  }).value
}

/** Read one external worker status record from SQLite by worker id. */
export function getSqliteWorkerStatus(
  table: DocumentTable,
  id: string,
): StoredDoc<WorkerStatus> | undefined {
  const found = readRecord<WorkerStatus>(table, KIND_WORKER, id)
  if (!found) return undefined
  assertWorkerStatusSchema(found.value, id)
  return found
}

/** List all external worker status records in SQLite ordered by worker id. */
export function listSqliteWorkerStatuses(table: DocumentTable): StoredDoc<WorkerStatus>[] {
  const docs = listRecords<WorkerStatus>(table, KIND_WORKER, "1 = 1", [], "id ASC")
  for (const doc of docs) assertWorkerStatusSchema(doc.value, doc.value.id)
  return docs
}
