/**
 * The way out of an offline refusal of the commit gate.
 *
 * The approval of a checkout lives in the slot of that checkout (D4): a session that
 * validated its request in a worktree holds its approval there, and the commit of another
 * checkout of the same repository finds nothing in its own slot. The refusal names the
 * worktree that holds the approval and the command that binds it for the checkout that
 * commits - it never copies an approval from one cache into another.
 */

import type { ApprovalToken, Store } from "../store/types.js"
import { gitDir, gitRepoRoot, gitWorktreeList } from "./git-checkout.js"
import { BOARD_DOWN_PROCEDURE, formatStoreUnavailableRefusal } from "./refusal-text.js"

/** One checkout of the repository, with the key of its approval slot. */
export interface CheckoutRef {
  /** The working directory of the checkout. */
  path: string
  /** The canonical git directory - the key of the approval slot of this checkout. */
  gitDir: string
  /** The branch of the checkout; a linked worktree of OpenCode is a detached HEAD. */
  branch: string
}

/**
 * The checkouts of the repository, each with the key of its approval slot.
 *
 * A worktree whose directory is gone is left out: it holds no approval that could be bound.
 */
export function listRepositoryCheckouts(cwd: string): CheckoutRef[] {
  const checkouts: CheckoutRef[] = []
  for (const entry of gitWorktreeList(cwd)) {
    let dir = ""
    try {
      dir = gitDir(entry.path)
    } catch {
      continue
    }
    checkouts.push({ path: entry.path, gitDir: dir, branch: entry.branch })
  }
  return checkouts
}

/** An approval of another checkout that could cover the commit in flight. */
export interface RecoverableApproval {
  /** The checkout that holds the approval. */
  checkout: CheckoutRef
  /** The approval token in its slot. */
  token: ApprovalToken
}

/**
 * The approvals of the other checkouts of the repository that could cover this commit.
 *
 * Two approvals qualify: one of the session that commits - the session that validated the
 * request in its own worktree - and one that covers the paths this commit stages. An
 * approval without a request is left out: a validation is what binds an approval, and a
 * token without a request has nothing to validate.
 */
export async function findRecoverableApprovals(
  store: Store,
  cwd: string,
  criteria: { sessionId: string; stagedPaths: string[] },
): Promise<RecoverableApproval[]> {
  const own = gitDir(cwd)
  const found: RecoverableApproval[] = []
  for (const checkout of listRepositoryCheckouts(cwd)) {
    if (checkout.gitDir === own) continue
    let approvalToken: ApprovalToken | undefined
    try {
      approvalToken = await store.getApprovalToken(checkout.gitDir, false)
    } catch {
      // The slot of that checkout holds no approval while the board is down.
      continue
    }
    if (!approvalToken?.requestId) continue
    const sameSession = Boolean(criteria.sessionId) && approvalToken.sessionId === criteria.sessionId
    const samePaths = approvalToken.paths.some((p) => criteria.stagedPaths.includes(p))
    if (!sameSession && !samePaths) continue
    found.push({ checkout, token: approvalToken })
  }
  return found
}

/**
 * The way out, as the refusal prints it.
 *
 * The command is the one that binds the approval for the checkout that commits: it runs in
 * the worktree that holds the request - so the record stays where it was recorded - and it
 * names the committing checkout as `--repo`, so the tree is built there and the approval
 * lands in the slot of that checkout.
 */
export function formatRecoveryAdvice(
  approvals: RecoverableApproval[],
  context: { cwd: string; stagedPaths: string[]; sessionId: string },
): string {
  if (approvals.length === 0) {
    return [
      "The way out — no approval of another checkout of this repository can be bound for this commit.",
      "",
      "Looked in the approval slot of every other checkout of this repository: none of them",
      "holds an approval of this commit.",
      "",
      "To continue, record the request and validate it in a checkout whose records this one can read:",
      "a checkout reads its own outbox and the shared snapshot, not the outbox of another checkout.",
      "",
      "Bypassing the commit gate is Simon's decision, not the agent's:",
      `  ${BOARD_DOWN_PROCEDURE}.`,
      "",
    ].join("\n")
  }
  const target = gitRepoRoot(context.cwd)
  const pathsFlag = context.stagedPaths.length > 0 ? ` --paths ${context.stagedPaths.join(",")}` : ""
  const lines = [
    "The way out — the approval of this commit is in another checkout of this repository.",
    "",
    "Looked in the approval slot of every other checkout of this repository and found:",
    "",
  ]
  for (const { checkout, token } of approvals) {
    const session = token.sessionId ?? context.sessionId
    lines.push(
      `  worktree:       ${checkout.path}`,
      `  branch:         ${checkout.branch}`,
      `  request:        ${token.requestId}`,
      `  session:        ${session}`,
      `  approved paths: ${token.paths.length > 0 ? token.paths.join(", ") : "(the whole index)"}`,
      `  staged paths:   ${context.stagedPaths.length > 0 ? context.stagedPaths.join(", ") : "(none)"}`,
      "",
      "  To bind it for this checkout, run this in that worktree:",
      `    cd ${checkout.path}`,
      `    rattorney request validation --session ${session} --request ${token.requestId} --verdict completed --repo ${target}${pathsFlag}`,
      "  The verdict is yours: `completed` when the evidence supports it, `judgement-needed` when it does not.",
      "",
    )
  }
  return lines.join("\n")
}

/**
 * The session that runs the gate, as the environment names it.
 *
 * The two variables are the two ways a session reaches the tool: the one the harness sets
 * and the one the shell of the session carries.
 */
export function gateSessionId(env: NodeJS.ProcessEnv): string {
  return env.RATTORNEY_SESSION_ID?.trim() || env.OPENCODE_SESSION_ID?.trim() || ""
}

/**
 * The refusal of a commit whose approval store could not be reached, with the way out that
 * the other checkouts of the repository offer.
 */
export async function formatPreCommitOutageRefusal(
  store: Store,
  cwd: string,
  err: unknown,
  env: NodeJS.ProcessEnv,
  stagedPaths: string[],
): Promise<string> {
  const sessionId = gateSessionId(env)
  const approvals = await findRecoverableApprovals(store, cwd, { sessionId, stagedPaths })
  const advice = formatRecoveryAdvice(approvals, { cwd, stagedPaths, sessionId })
  const detail = err instanceof Error ? err.message : String(err)
  const headline = detail.includes("offline cache holds no")
    ? "Offline mode: no commit approval is bound for this checkout:"
    : undefined
  return `${formatStoreUnavailableRefusal("pre-commit", err, store, headline)}\n${advice}`
}

/**
 * The refusal of a commit that no approval covers, with the way out the other checkouts of
 * the repository offer.
 *
 * The refusal of the gate and the way out are one message: the gate refuses because its own
 * slot holds no approval, and the approval of another checkout of the same repository may
 * hold the one this commit needs.
 */
export async function formatNoApprovalRefusal(
  store: Store,
  cwd: string,
  env: NodeJS.ProcessEnv,
  stagedPaths: string[],
): Promise<string> {
  const sessionId = gateSessionId(env)
  const approvals = await findRecoverableApprovals(store, cwd, { sessionId, stagedPaths })
  const advice = formatRecoveryAdvice(approvals, { cwd, stagedPaths, sessionId })
  return [
    "",
    "REFUSED by request-contract-attorney (pre-commit).",
    "",
    "There is no approval for this commit. The approval is the validated request:",
    "",
    "  1. git add <the intended paths>",
    "  2. rattorney commit show <the intended paths>   (the diff to read)",
    "  3. validate_request with observed evidence       (the validation binds the approval)",
    '  4. git commit -m "<message>" -- <the intended paths>',
    "",
    "The gate binds the tree and the paths of the validated request and refuses a",
    "commit that carries anything else.",
    "",
    advice,
  ].join("\n")
}
