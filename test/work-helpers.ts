import {
  MemoryStore,
  type Store,
} from "../src/index.js"
/**
 * A store that lets another writer slip a change in between the engine's read and its
 * guarded write - the deterministic stand-in for two sessions racing for one claim. Proves TST-RAT-003, TST-RAT-010, TST-RAT-011, TST-RAT-012, TST-RAT-040, TST-RAT-043, TST-RAT-081, TST-RAT-082 — the system requirements whose proof this suite carries.*/
export function racingStore(inner: MemoryStore, race: () => Promise<void>): Store {
  let raced = false
  return new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        if (prop === "putTaskIfMatch" && !raced) {
          raced = true
          return race().then(() => (value as (...a: unknown[]) => unknown).apply(target, args))
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
}
export const AT = new Date("2026-11-27T10:00:00.000Z")
export const MINUTE = 60 * 1000
