import { AsyncLocalStorage } from "node:async_hooks"

/**
 * Per-call checkout directory scope for `CachedRemoteStore`.
 *
 * A long-lived process such as the OpenCode plugin serves many sessions across many
 * worktrees from one store instance. Binding the session's checkout directory on the
 * async call chain lets every store operation read and write that worktree's own locker
 * without threading checkout paths through every engine method.
 */
interface CheckoutScope {
  readonly dir?: string
  readonly key?: string
}

const checkoutStorage = new AsyncLocalStorage<CheckoutScope>()

/** Run a callback with the active checkout directory bound for offline cache routing. */
export function runInCheckout<T>(dir: string, fn: () => T): T {
  return checkoutStorage.run({ dir }, fn)
}

/** Run a callback with an explicit offline checkout locker key bound directly. */
export function runInCheckoutKey<T>(key: string, fn: () => T): T {
  return checkoutStorage.run({ key }, fn)
}

/** Return the active checkout directory for the current async call chain, if any. */
export function activeCheckoutDir(): string | undefined {
  return checkoutStorage.getStore()?.dir
}

/** Return the explicitly bound offline checkout locker key for the current async call chain, if any. */
export function activeCheckoutKey(): string | undefined {
  return checkoutStorage.getStore()?.key
}
