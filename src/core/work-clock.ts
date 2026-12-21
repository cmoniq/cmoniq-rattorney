/**
 * The clock of the work engine.
 *
 * Every write of the engine carries the moment it happened, and the moment is taken the
 * same way everywhere: the caller may name it, the engine takes the wall clock otherwise.
 */

export function nowMs(now?: Date): number {
  return (now ?? new Date()).getTime()
}

export function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString()
}
