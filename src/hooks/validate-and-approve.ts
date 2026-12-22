import { RequestContractEngine } from "../core/engine.js"
import { type AnyValidationVerdict, type MessageRecord } from "../core/model.js"
import { type Store } from "../store/types.js"
import {
  gitApprovedPaths,
  gitBuildApprovedTree,
  gitCommitApprove,
} from "./git.js"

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
  const current = params.requestId
    ? ((await store.findMessageByRequestId(params.requestId)) ?? (await engine.currentRecord(params.session)))
    : await engine.currentRecord(params.session)
  const repoRoot = params.repoRoot || current?.repo || ""
  const explicit = params.paths ?? []
  const paths =
    explicit.length > 0
      ? explicit
      : repoRoot
        ? gitApprovedPaths(repoRoot, current?.paths ?? [])
        : (current?.paths ?? [])
  let validatedTree: string | undefined
  let validatedPaths: string[] | undefined
  if (repoRoot && paths.length > 0) {
    try {
      validatedTree = gitBuildApprovedTree(repoRoot, paths)
      validatedPaths = paths
    } catch {
      // Non-git repo or unstageable path: validation still records normally without a tree snapshot.
    }
  }
  const res = await engine.recordValidation({
    session: params.session,
    requestId: params.requestId,
    verdict: params.verdict,
    expectedResult: params.expectedResult,
    evidence: params.evidence,
    ...(validatedTree ? { validatedTree } : {}),
    ...(paths.length > 0 ? { validatedPaths: paths } : {}),
  })
  const validatedRequestId =
    res.requestId ?? params.requestId ?? res.record?.requests.find((r) => r.validation)?.id
  if (res.ok && validatedRequestId && repoRoot && validatedTree && validatedPaths && validatedPaths.length > 0) {
    const bound = await bindValidatedApproval(store, repoRoot, {
      requestId: validatedRequestId,
      sessionId: params.session,
      paths: validatedPaths,
      validatedTree,
    })
    if (bound.approved) {
      return {
        ...res,
        approved: true,
        approvalNote: `Commit approval bound for validated request ${validatedRequestId} (${validatedPaths.length} path(s)).`,
      }
    }
  }
  return { ...res, approved: false }
}
