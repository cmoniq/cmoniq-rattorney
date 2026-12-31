import type { WorkerStatus } from "../core/worker-status.js"
import type { CouchDbClient } from "./couchdb-client.js"
import { stripCouchMeta, type CouchDoc } from "./couchdb-document.js"
import { assertWorkerStatusSchema, StoreUnavailableError, type StoredDoc } from "./types.js"

/** CouchDB persistence helpers for external worker status heartbeats (`SRQ-RAT-230`). */

export async function putCouchWorkerStatus(
  client: CouchDbClient,
  workersDb: string,
  worker: WorkerStatus,
): Promise<WorkerStatus> {
  assertWorkerStatusSchema(worker, worker.id)
  await client.upsert(workersDb, worker.id, worker as unknown as Record<string, unknown>)
  return worker
}

export async function getCouchWorkerStatus(
  client: CouchDbClient,
  workersDb: string,
  id: string,
): Promise<StoredDoc<WorkerStatus> | undefined> {
  const doc = await client.getRawDoc(workersDb, id)
  if (!doc) return undefined
  assertWorkerStatusSchema(doc as { schemaVersion?: number; id?: string }, id)
  return {
    value: stripCouchMeta<WorkerStatus>(doc),
    rev: typeof doc._rev === "string" ? doc._rev : undefined,
  }
}

export async function listCouchWorkerStatuses(
  client: CouchDbClient,
  workersDb: string,
): Promise<StoredDoc<WorkerStatus>[]> {
  const res = await client.request("POST", `/${encodeURIComponent(workersDb)}/_find`, {
    selector: { type: "worker-status" },
    limit: 1000,
  })
  if (res.status === 404) return []
  if (res.status !== 200) {
    throw new StoreUnavailableError(
      `Reading worker statuses from "${workersDb}" failed: HTTP ${res.status} ${JSON.stringify(res.data)}`,
    )
  }
  const rawDocs = Array.isArray(res.data.docs) ? (res.data.docs as CouchDoc[]) : []
  const docs: StoredDoc<WorkerStatus>[] = []
  for (const raw of rawDocs) {
    const value = stripCouchMeta<WorkerStatus>(raw)
    assertWorkerStatusSchema(value, value.id)
    docs.push({ value, rev: typeof raw._rev === "string" ? raw._rev : undefined })
  }
  return docs.sort((a, b) => (a.value.id < b.value.id ? -1 : a.value.id > b.value.id ? 1 : 0))
}
