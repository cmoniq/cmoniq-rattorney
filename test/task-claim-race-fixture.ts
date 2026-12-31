/**
 * Shared test fixture for deterministic concurrent task-claim race and offline-replay tests (`SRQ-RAT-224`).
 */
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  RemoteHttpStore,
  SqliteStore,
  startRattorneyHttpServer,
  StoreUnavailableError,
  WorkEngine,
  type Store,
  type Task,
  type TaskFilter,
} from "../src/index.js"

export const TASK_A = "task:2026-12-30-claim-race-alpha"
export const TASK_B = "task:2026-12-30-claim-race-beta"
export const TASK_C = "task:2026-12-30-claim-race-gamma"
export const API_TOKEN = "claim-race-test-token-01"
const BARRIER_TIMEOUT_MS = 5000

export interface Barrier {
  wait(timeoutMs?: number): Promise<void>
}

export function createBarrier(parties: number, label = "barrier"): Barrier {
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    async wait(timeoutMs = BARRIER_TIMEOUT_MS): Promise<void> {
      arrived += 1
      if (arrived >= parties) {
        release()
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out (${arrived}/${parties})`)), timeoutMs)
      })
      try {
        await Promise.race([gate, timeout])
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}

export interface StoreHooks {
  beforePut?: (info: { task: Task; expectedRev: string | undefined; count: number }) => Promise<void> | void
  afterPut?: (info: { task: Task; expectedRev: string | undefined; count: number }) => Promise<void> | void
  beforeListOngoing?: (info: { filter: TaskFilter | undefined; count: number }) => Promise<void> | void
}

export function instrumentStore(inner: Store, hooks: StoreHooks): Store {
  let putCount = 0
  let listOngoingCount = 0
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "putTaskIfMatch") {
        return async (task: Task, expectedRev: string | undefined): Promise<void> => {
          putCount += 1
          const count = putCount
          if (hooks.beforePut) await hooks.beforePut({ task, expectedRev, count })
          await target.putTaskIfMatch(task, expectedRev)
          if (hooks.afterPut) await hooks.afterPut({ task, expectedRev, count })
        }
      }
      if (prop === "listTasks") {
        return async (filter?: TaskFilter) => {
          const isOngoing = Boolean(filter?.statuses?.length === 1 && filter.statuses[0] === "ongoing")
          if (isOngoing) {
            listOngoingCount += 1
            if (hooks.beforeListOngoing) await hooks.beforeListOngoing({ filter, count: listOngoingCount })
          }
          return await target.listTasks(filter)
        }
      }
      const value = Reflect.get(target, prop, target) as unknown
      return typeof value === "function" ? (value.bind(target) as unknown) : value
    },
  })
}

export function makeClaimRaceTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `rattorney-claim-race-${prefix}-`))
}

export async function seedConflictingTasks(
  store: Store,
  { asymmetric = false }: { asymmetric?: boolean } = {},
): Promise<void> {
  const work = new WorkEngine(store)
  for (const id of [TASK_A, TASK_B, TASK_C]) {
    const created = await work.createTask({ id, title: `Task ${id}`, project: "demo" })
    assert.ok(created.ok, created.detail)
  }
  if (asymmetric) {
    const docA = (await store.getTask(TASK_A))!.value
    await store.putTask({ ...docA, conflictsWith: [TASK_B] })
  } else {
    const updated = await work.updateTask(TASK_A, { conflictsWith: [TASK_B] })
    assert.ok(updated.ok, updated.detail)
  }
}

export async function resetTasksOpen(store: Store, ids: readonly string[] = [TASK_A, TASK_B]): Promise<void> {
  for (const id of ids) {
    const doc = await store.getTask(id)
    if (!doc) continue
    const clean: Task = {
      ...doc.value,
      status: "open",
      updatedAt: new Date().toISOString(),
    }
    delete clean.claim
    delete clean.reservation
    await store.putTask(clean)
  }
}

export async function startSqliteHttpServer(dir: string) {
  const backend = new SqliteStore({ path: join(dir, "server.sqlite") })
  await backend.init()
  const server = await startRattorneyHttpServer({
    store: backend,
    token: API_TOKEN,
    host: "127.0.0.1",
    port: 0,
  })
  return {
    backend,
    server,
    newClient: () => new RemoteHttpStore({ url: server.url, token: API_TOKEN, timeoutMs: 5000 }),
    close: async () => {
      await server.close()
      backend.close()
    },
  }
}

export function makeToggleableRemote(
  inner: RemoteHttpStore,
  isOffline: () => boolean,
  ops?: ReadonlySet<string>,
): RemoteHttpStore {
  return new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown
      if (typeof value !== "function") return value
      const name = String(prop)
      if (ops && !ops.has(name)) return value.bind(target)
      return async (...args: unknown[]) => {
        if (isOffline()) {
          if (name === "health") {
            return { ok: false, backend: "remote", endpoint: target.endpoint, detail: "simulated outage" }
          }
          throw new StoreUnavailableError(`simulated outage on ${name}`)
        }
        return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
      }
    },
  })
}
