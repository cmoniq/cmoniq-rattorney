import type { DatabaseSync } from "node:sqlite"

/** The kinds of document the store holds - one row per document in the table. */
export const KIND_MESSAGE = "message"
export const KIND_TOKEN = "token"
export const KIND_LEDGER = "ledger"
export const KIND_TASK = "task"
export const KIND_INCIDENT = "incident"
export const KIND_MEMORY = "memory"
export const KIND_WORKER = "worker"

/**
 * The columns that index the documents.
 *
 * The document itself stays in `payload` as its own JSON: these columns are the index of
 * the document - what the listings filter and order by - and not a second copy of it. A
 * column that a kind does not use stays empty.
 */
export const INDEX_COLUMNS = [
  "session",
  "stamp",
  "state",
  "repo",
  "repo_common",
  "request_ids",
  "project",
  "chain",
  "status",
  "created_at",
  "date",
  "tags",
  "supersedes",
  "sha",
  "tree",
  "approved_at",
] as const

export type IndexColumn = (typeof INDEX_COLUMNS)[number]

/**
 * Create the one table that holds every document (idempotent).
 *
 * One table keeps one write path for all six kinds of document: the kind tells them apart,
 * the id tells one document from another. The kinds share the id space of the store - a
 * message is `msg:...`, a task `task:...`, an incident `inc:...`, a memory `mem_...`, an
 * approval token `token:...` and a ledger entry `commit:...` - so `(kind, id)` names one
 * document without a second naming scheme.
 */
export function createSchema(db: DatabaseSync): void {
  const columns = INDEX_COLUMNS.map((name) => `  ${name} TEXT`).join(",\n")
  db.exec(`
CREATE TABLE IF NOT EXISTS documents (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  payload TEXT NOT NULL,
${columns},
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS documents_session ON documents(kind, session);
CREATE INDEX IF NOT EXISTS documents_project ON documents(kind, project);
CREATE INDEX IF NOT EXISTS documents_tree ON documents(kind, tree);
`)
}
