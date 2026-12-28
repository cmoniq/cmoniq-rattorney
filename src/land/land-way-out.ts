/**
 * The commands that resolve the open ends of a landing (SRQ-RAT-168).
 *
 * A refusal, a warning and an open end of a landing name the command that resolves it: the
 * reader of the message knows what to run next instead of searching for it. The commands
 * live here, in one place, so that every message of the landing names the same way out.
 */

/** The way out of a landing that has to run in the worktree of the branch it lands. */
export function wayOutInWorktreeOfBranch(): string {
  return [
    "The way out: land the branch from the worktree that carries it.",
    "  git worktree list",
    "  cd <the worktree of the branch>",
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose worktree carries uncommitted work. */
export function wayOutOfDirtyWorktree(): string {
  return [
    "The way out: commit the change in the worktree or stash it, then land again.",
    '  git commit -a -m "<what the change is>"',
    "  git stash",
  ].join("\n")
}

/** The way out of a landing blocked by a stale git index.lock in the worktree git-dir. */
export function wayOutOfIndexLock(lockPath: string): string {
  return [
    "The way out: verify no git process is still active in this worktree, remove the stale lock, and land again:",
    `  rm -f ${lockPath}`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose branch carries merge commits. */
export function wayOutOfMergeCommits(upstream: string): string {
  return [
    "The way out: rebase the branch onto the base branch instead of merging it.",
    `  git rebase ${upstream}`,
  ].join("\n")
}

/** The way out of a landing whose base branch of the remote is unknown. */
export function wayOutOfUnknownBase(remote: string, base: string): string {
  return [
    "The way out: fetch the base branch of the remote.",
    `  git fetch ${remote} ${base}`,
  ].join("\n")
}

/** The way out of a landing whose rebase stopped on a conflict. */
export function wayOutOfConflict(upstream: string): string {
  return [
    "The way out: settle the conflict in the worktree and land the branch again.",
    `  git rebase ${upstream}`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose commit carries no header the repository declares. */
export function wayOutOfFailedHeader(sha: string): string {
  return [
    "The way out: write the header the repository declares and amend the commit.",
    `  git commit --amend -m "<header> <what the commit does>"   # the commit ${sha.slice(0, 9)}`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose commit the ledger does not hold. */
export function wayOutOfUnapprovedCommit(sha: string): string {
  return [
    "The way out: attest the commit in the ledger and land again.",
    `  rattorney commit attest --sha ${sha} --request <request-id>`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose push the remote refused. */
export function wayOutOfRefusedPush(): string {
  return [
    "The way out: land the branch again - the landing rebases it onto the base branch of the remote and pushes it again.",
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose push could not be confirmed. */
export function wayOutOfUnknownPush(remote: string, base: string): string {
  return [
    "The way out: read the base branch of the remote and land the branch again.",
    `  git fetch ${remote} ${base}`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose configured remote could not be reached. */
export function wayOutOfUnreachableRemote(remote: string, base: string, branch?: string): string {
  const fromRef = branch && branch !== "HEAD" ? branch : "<current-branch>"
  return [
    "The way out:",
    "  1. If this command ran inside a network-isolated sandbox or hit a transient outage, retry with network access once the remote is reachable:",
    `       rattorney land --base ${base} --remote ${remote}`,
    "  2. While offline, commits stay safely on this branch (do not advance local main without pushing). To start follow-up work on top of these commits:",
    `       rattorney worktree create <next-branch> --from ${fromRef}`,
  ].join("\n")
}

/** The way out of a landing blocked by another landing holding the repository lock. */
export function wayOutOfLandLock(lockPath: string, holderPid?: number): string {
  return [
    "The way out: wait for the other landing to finish (or verify whether its process is still alive), then land again:",
    ...(holderPid !== undefined ? [`  ps -p ${holderPid} -o pid,cmd`] : []),
    `  ls -l ${lockPath}`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of an online landing whose primary checkout could not advance to the landed commit. */
export function wayOutOfPrimarySync(
  primary: string | undefined,
  remote: string,
  base: string,
): string {
  return [
    "The way out: inspect the primary checkout, settle any local-only commits or overlapping dirty files, and realign it:",
    ...(primary === undefined ? [] : [`  git -C ${primary} status --short --branch`]),
    "  rattorney primary realign --apply",
    `  git fetch ${remote} ${base}`,
  ].join("\n")
}

/** The way out of a landing whose local base branch holds commits it did not carry. */
export function wayOutOfLocalOnlyCommits(): string {
  return [
    "The way out: move the local base branch onto the base branch of the remote.",
    "  rattorney primary realign",
  ].join("\n")
}

/** The way out of a landing whose primary checkout carries uncommitted work. */
export function wayOutOfUncommittedEntries(primary: string | undefined): string {
  return [
    "The way out: commit the work of the primary checkout or stash it.",
    ...(primary === undefined ? [] : [`  cd ${primary}`]),
    '  git commit -a -m "<what the change is>"',
    "  git stash",
  ].join("\n")
}

/** The way out of a landing whose command before the landing failed. */
export function wayOutOfFailedBeforeHook(source: string): string {
  return [
    "The way out: fix the command, or take it out of the configuration of the repository.",
    `  ${source}`,
    "  rattorney land",
  ].join("\n")
}

/** The way out of a landing whose command after rebase failed before push. */
export function wayOutOfFailedAfterRebaseHook(source: string, backupRef: string): string {
  return [
    "The way out: fix the failure in this rebased worktree, commit, and land again — or restore the pre-rebase tip:",
    "  rattorney land",
    `  git reset --hard ${backupRef}`,
    `  # hook configuration: ${source}`,
  ].join("\n")
}

/** The way out of a landing whose command after the landing failed. */
export function wayOutOfFailedAfterHook(command: string): string {
  return [
    "The way out: run the command by hand - the landing stands.",
    `  ${command}`,
  ].join("\n")
}

/** The way out of a landing that left open or ongoing tasks behind. */
export function wayOutOfOpenTasks(commands: readonly string[]): string {
  return [
    "The way out: verify any remaining checks and close each finished task:",
    ...commands.map((command) => `  ${command}`),
  ].join("\n")
}

/**
 * Post-landing hint suggesting a handover note and a fresh session so long-running contexts
 * stay lean after work has landed (SRQ-RAT-168).
 */
export function postLandFreshSessionHint(openTaskIds: readonly string[] = []): string {
  const target = openTaskIds.length === 1 ? openTaskIds[0] : "<task-id>"
  return [
    "Next step: work has landed — if more work remains, record a handover note on the task and start a fresh session so context stays lean:",
    `  rattorney task note ${target} --kind handoff --text "<next steps>"`,
  ].join("\n")
}
