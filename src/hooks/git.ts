/**
 * The git hooks of the request contract; each answers with an exit code and a refusal.
 *
 * Each hook lives in a module of its own (`pre-commit-hook.ts`, `post-commit-hook.ts`,
 * `pre-push-hook.ts`), alongside checkout identity, context, and approval helpers.
 * Importers of this module keep one stable entry point.
 */
export { gitCommonDir, gitDir, gitRepoRoot } from "./git-checkout.js"
export { BOARD_DOWN_PROCEDURE, formatStoreUnavailableRefusal } from "./refusal-text.js"
export {
  CHECKOUT_GUARD_FILE,
  gitConfigGet,
  gitConfigGetGlobal,
  gitPushRemotes,
  isOwnerCommit,
  readCheckoutGuardMode,
  readWorktreeFacts,
} from "./git-context.js"
export type { HookOutcome } from "./hook-outcome.js"
export {
  gitApprovedPaths,
  gitBuildApprovedTree,
  gitCommitApprove,
  gitCommitShow,
  gitIsCommitApproved,
  gitIsTreeApproved,
  gitRecordApprovedCommit,
} from "./git-approval.js"
export { runPreCommitHook, runPreMergeCommitHook } from "./pre-commit-hook.js"
export { runPostCommitHook } from "./post-commit-hook.js"
export { runPrePushHook } from "./pre-push-hook.js"
