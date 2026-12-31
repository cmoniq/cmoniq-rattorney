import { RequestContractEngine } from "../core/engine.js"
import { type AnyValidationVerdict, type MessageRecord } from "../core/model.js"
import { resolveRequestRecord } from "../core/target-record.js"
import {
  branchCommittedPaths,
  findUntouchedRizzdecks,
  formatValidationRizzdeckNote,
} from "../land/land-rizzdeck.js"
import { type Store } from "../store/types.js"
import {
  gitApprovedPaths,
  gitBuildApprovedTree,
  gitCommitApprove,
  gitDir,
} from "./git.js"

/** Cached approved paths, tree hash, gitDir, and rizzdeck note shared across items of a single batch validation call. */
export type ValidationTreeCache = Map<
  string,
  {
    readonly paths: string[]
    readonly tree?: string
    readonly tokenKey?: string
    readonly rizzdeckNote?: string
  }
>

/**
 * The approval of a request and the approval of a commit are one thing.
 *
 * The functions here bind the commit approval that follows a validation: the validation
 * covers the tree and the paths of the commit, and the approval follows from it. They live
 * in a module of their own, because the hooks of git are about the gate and this is about
 * the request that the gate serves.
 */

/**
 * Bind the approval of a validated request when the working tree for `paths` still matches
 * the exact `validatedTree` snapshotted when the request was validated.
 *
 * The validation of the request is the approval (D1): the evidence-backed check of the agent
 * against the expected-result covers the tree and the paths of the commit that follows. No
 * toggle stands between the two (D27) - the repository has no say in it.
 *
 * The tree is the whole content the commit may record, so the binding fails when the
 * working tree changed after the validation.
 */
export async function bindValidatedApproval(
  store: Store,
  cwd: string,
  params: { requestId: string; sessionId: string; paths: string[]; validatedTree?: string },
): Promise<{ approved: boolean; tree?: string; reason?: string }> {
  if (!params.validatedTree || params.paths.length === 0) {
    return { approved: false, reason: "no validated tree snapshot on request" }
  }
  let currentTree = ""
  try {
    currentTree = gitBuildApprovedTree(cwd, params.paths)
  } catch (err) {
    return { approved: false, reason: err instanceof Error ? err.message : String(err) }
  }
  if (currentTree !== params.validatedTree) {
    return { approved: false, reason: "working tree changed after validation" }
  }
  await gitCommitApprove(store, cwd, params.paths, {
    requestId: params.requestId,
    sessionId: params.sessionId,
    source: "agent",
    precomputed: { tree: currentTree },
  })
  return { approved: true, tree: currentTree }
}

export interface ValidateAndApproveParams {
  session: string
  requestId?: string
  verdict: AnyValidationVerdict
  expectedResult?: string
  evidence?: string
  /** Optional repo root; falls back to the session record's `repo` when omitted. */
  repoRoot?: string
  /** Optional explicit paths (e.g. CLI `--paths`); when omitted/empty, uses git-approved paths of the record. */
  paths?: string[]
  /** Optional opt-in passive dead-man switch (`SRQ-RAT-217`, allowed only when verdict is `judgement-needed`). */
  onNoReply?: unknown
  /** Optional per-batch cache so multi-item `validate_request` computes the git tree once. */
  treeCache?: ValidationTreeCache
}

export interface ValidateAndApproveResult {
  ok: boolean
  message: string
  record?: MessageRecord
  /** The request the validation landed on. */
  requestId?: string
  approved: boolean
  approvalNote?: string
}

/**
 * Shared validation + commit-approval binding for the CLI and every adapter.
 *
 * Both `completed` and `judgement-needed` snapshot the validated tree and bind a commit
 * approval token (D13: `judgement-needed` does not stop the work or the commit). Keeping
 * this in one shared function guarantees adapters cannot diverge from the CLI.
 */
export async function validateAndApproveRequest(
  engine: RequestContractEngine,
  store: Store,
  params: ValidateAndApproveParams,
): Promise<ValidateAndApproveResult> {
  const resolved = params.requestId ? await resolveRequestRecord(store, params.requestId) : undefined
  const current = resolved?.record ?? (await engine.currentRecord(params.session))
  const resolvedRequestId = resolved?.requestId ?? params.requestId
  const repoRoot = params.repoRoot || current?.repo || ""
  const explicit = params.paths ?? []
  const rawPaths = explicit.length > 0 ? explicit : (current?.paths ?? [])
  const cacheKey = repoRoot ? `${repoRoot}\0${explicit.length > 0 ? "1" : "0"}\0${rawPaths.join("\0")}` : undefined
  const cached = cacheKey ? params.treeCache?.get(cacheKey) : undefined
  let paths: string[]
  let validatedTree: string | undefined
  let validatedPaths: string[] | undefined
  let tokenKey: string | undefined
  let rizzdeckNote: string | undefined
  if (cached) {
    paths = cached.paths
    validatedTree = cached.tree
    validatedPaths = cached.tree && paths.length > 0 ? paths : undefined
    tokenKey = cached.tokenKey
    rizzdeckNote = cached.rizzdeckNote
  } else {
    paths = explicit.length > 0 ? explicit : repoRoot ? gitApprovedPaths(repoRoot, rawPaths) : rawPaths
    if (repoRoot && paths.length > 0) {
      try {
        validatedTree = gitBuildApprovedTree(repoRoot, paths)
        validatedPaths = paths
        tokenKey = gitDir(repoRoot)
      } catch {
        // Non-git repo or unstageable path: validation still records normally without a tree snapshot.
      }
      // Check for untouched project rizzdecks without spawning git when no project carries a rizzdeck.
      const localUntouched = findUntouchedRizzdecks(repoRoot, paths, paths)
      if (localUntouched.length > 0) {
        const covered = [...paths, ...branchCommittedPaths(repoRoot)]
        rizzdeckNote = formatValidationRizzdeckNote(
          findUntouchedRizzdecks(repoRoot, paths, covered),
        )
      }
    }
    if (cacheKey && params.treeCache) {
      params.treeCache.set(cacheKey, { paths, tree: validatedTree, tokenKey, rizzdeckNote })
    }
  }
  const res = await engine.recordValidation({
    session: params.session,
    requestId: resolvedRequestId,
    verdict: params.verdict,
    expectedResult: params.expectedResult,
    evidence: params.evidence,
    ...(validatedTree ? { validatedTree } : {}),
    ...(paths.length > 0 ? { validatedPaths: paths } : {}),
    ...(params.onNoReply !== undefined ? { onNoReply: params.onNoReply } : {}),
  })
  const validatedRequestId =
    res.requestId ?? resolvedRequestId ?? res.record?.requests.find((r) => r.validation)?.id
  if (res.ok && validatedRequestId && repoRoot && validatedTree && validatedPaths && validatedPaths.length > 0) {
    try {
      await gitCommitApprove(store, repoRoot, validatedPaths, {
        requestId: validatedRequestId,
        sessionId: params.session,
        source: "agent",
        precomputed: { tree: validatedTree, tokenKey },
      })
      const baseNote = `Commit approval bound for validated request ${validatedRequestId} (${validatedPaths.length} path(s)).`
      return {
        ...res,
        approved: true,
        approvalNote: rizzdeckNote ? `${baseNote}\n${rizzdeckNote}` : baseNote,
      }
    } catch {
      // Fall through cleanly if approval binding cannot complete.
    }
  }
  return { ...res, approved: false }
}
