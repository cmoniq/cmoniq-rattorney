import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { MemoryStore, RequestContractEngine, StoreUnavailableError, runPostCommitHook } from "../src/index.js"
import { git, scratchRepo } from "./offline-fixtures.js"

/**
 * Proves TST-RAT-089 — while the board is down, a commit that a rebase replays reports a note,
 * and every other commit without a readable approval still warns.
 */

/** A store whose board is down and whose cache holds no approval. */
class UnreachableStore extends MemoryStore {
  override async getApprovalToken(repo: string): Promise<never> {
    throw new StoreUnavailableError(`The board is unreachable and the offline cache holds no pending approval for ${repo}.`)
  }
}

test("a commit that a rebase replays is noted, not warned", async (t) => {
  const repo = scratchRepo(t)
  const store = new UnreachableStore()
  const engine = new RequestContractEngine(store)
  mkdirSync(join(git(repo, ["rev-parse", "--absolute-git-dir"]).trim(), "rebase-merge"))

  const outcome = await runPostCommitHook(store, engine, repo)

  assert.equal(outcome.exitCode, 0)
  assert.equal(outcome.stderr, undefined)
  assert.match(outcome.note ?? "", /rebase replays/)
})

test("an ordinary commit without a readable approval still warns", async (t) => {
  const repo = scratchRepo(t)
  const store = new UnreachableStore()
  const engine = new RequestContractEngine(store)

  const outcome = await runPostCommitHook(store, engine, repo)

  assert.equal(outcome.exitCode, 0)
  assert.equal(outcome.note, undefined)
  assert.match(outcome.stderr ?? "", /WARNING: post-commit could not read pending approval/)
})
