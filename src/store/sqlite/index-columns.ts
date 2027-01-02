import type { MessageRecord } from "../../core/model.js"
import type { CommitLedgerEntry } from "../types.js"
import type { Incident, Task } from "../../core/work-model.js"
import type { Memory } from "../../core/memory-model.js"
import { hasOpenRequest } from "../offline/filters.js"
import type { ColumnValues } from "./document-table.js"

/**
 * The index columns of one document.
 *
 * The columns are what the listings filter and order by - they are the index of the
 * document, not a second copy of it. The document itself stays in the payload.
 *
 * A list of values is stored as a JSON array: the queries ask SQLite whether the array
 * holds a value, so a tag or a request id is found by its own value and not by a part
 * of a neighbour.
 */

/** The index columns of a message record. */
export function messageColumns(record: MessageRecord): ColumnValues {
  return {
    session: record.session,
    stamp: record.stamp,
    state: record.state,
    repo: record.repo ?? null,
    repo_common: record.repoCommon ?? null,
    request_ids: JSON.stringify(record.requests.map((request) => request.id)),
    has_open_requests: hasOpenRequest(record) ? "1" : "0",
  }
}

/** The index columns of a task. */
export function taskColumns(task: Task): ColumnValues {
  return {
    project: task.project,
    chain: task.chain ?? null,
    status: task.status,
    tags: JSON.stringify(task.tags ?? []),
    created_at: task.createdAt,
  }
}

/** The index columns of an incident. */
export function incidentColumns(incident: Incident): ColumnValues {
  return {
    project: incident.project,
    status: incident.status,
    tags: JSON.stringify(incident.tags ?? []),
    created_at: incident.createdAt,
  }
}

/** The index columns of a memory. */
export function memoryColumns(memory: Memory): ColumnValues {
  return {
    date: memory.date,
    tags: JSON.stringify(memory.tags),
    supersedes: JSON.stringify(memory.supersedes ?? []),
  }
}

/** The index columns of a ledger entry. */
export function ledgerColumns(entry: CommitLedgerEntry): ColumnValues {
  return {
    repo: entry.repo,
    sha: entry.sha,
    tree: entry.tree,
    approved_at: entry.approvedAt,
  }
}
