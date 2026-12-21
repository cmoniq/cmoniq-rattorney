import {
  RECORD_SCHEMA_VERSION,
  WORK_SCHEMA_VERSION,
  type Incident,
  type Memory,
  type MessageRecord,
  type Task,
} from "../src/index.js"

/**
 * The records the store contract is proved with.
 *
 * Every builder names one field of the record it builds, so a test that fails points at
 * the field that changed.
 */

export const REPO = "/home/dev/project/.git"
export const COMMON_REPO = "/home/dev/project/.git"

/** A message record of one session. */
export function messageRecord(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "msg:2026-12-12T08-00-00-000Z:ses_a",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    session: "ses_a",
    repo: "/home/dev/project",
    repoCommon: COMMON_REPO,
    received: "2026-12-12T08:00:00.000Z",
    stamp: "2026-12-12T08-00-00-000Z",
    state: "reading",
    prompt: "Add the local store",
    requests: [{ id: "2026-12-12T08-00-00-000Z_r1", state: "open" }],
    updatedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

/** A task of one project. */
export function taskRecord(overrides: Partial<Task> = {}): Task {
  return {
    id: "task:2026-12-12T08-00-00-000Z-add-the-local-store",
    schemaVersion: WORK_SCHEMA_VERSION,
    type: "task",
    title: "Add the local store",
    status: "open",
    project: "rattorney",
    chain: "vision2-shared-workbench",
    blockedBy: [],
    verification: [],
    notes: [],
    commits: [],
    requestIds: [],
    body: "The plan of the task.",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

/** An incident of one project. */
export function incidentRecord(overrides: Partial<Incident> = {}): Incident {
  return {
    id: "inc:2026-12-12-the-store-is-unreachable",
    schemaVersion: WORK_SCHEMA_VERSION,
    type: "incident",
    title: "The store is unreachable",
    severity: "medium",
    status: "open",
    project: "rattorney",
    remediationTaskIds: [],
    requestIds: [],
    commits: [],
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

/** A memory of one day. */
export function memoryRecord(overrides: Partial<Memory> = {}): Memory {
  return {
    id: "mem_2026-12-12_the-rule-of-the-local-store",
    schemaVersion: 1,
    type: "memory",
    title: "The rule of the local store",
    date: "2026-12-12",
    tags: ["store", "local"],
    body: "The local store needs no server.",
    createdAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}
