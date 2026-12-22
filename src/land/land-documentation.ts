import { git } from "../hooks/git-commands.js"
import { gitConfigGet } from "../hooks/git-context.js"
import { parseHeaderFields } from "../hooks/commit-header-fields.js"
import { isCommitFormatEnabled, parseGitBool } from "../hooks/commit-msg.js"
import { loadCommitFormatConfig, type CommitFormatConfig } from "../hooks/commit-msg-config.js"
import { loadFeatures } from "../charter/config.js"
import { loadDocumentationConfig, type DocumentationConfig } from "./land-documentation-config.js"
import { findUntouchedRizzdecks, formatLandingRizzdeckWarning } from "./land-rizzdeck.js"

/**
 * The warning about commits that change the behaviour of the product without a commit that
 * documents them (SRQ-RAT-165).
 *
 * The rules belong to the repository: it names the kinds of commit that change the behaviour,
 * the prefix that marks a commit as documentation, and where its documentation lives. The
 * warning names the commits that no documentation commit follows and asks for a check - never
 * for a page. It never changes the result of the landing.
 */

/** A commit of a landing, with its subject. */
export interface LandedCommit {
  /** The commit the landing carried. */
  readonly sha: string
  /** The subject of the commit, which holds its header. */
  readonly subject: string
}

/** A commit that changes the behaviour of the product. */
interface BehaviourCommit {
  readonly sha: string
  readonly subject: string
  readonly project: string
  readonly task?: string
}

/** The question the warning asks: a check, not a page. */
function checkOf(project: string, prefix: string): string {
  return (
    `Check whether a page of the documentation of ${project} now describes something that is no longer true, ` +
    `or misses something a user needs. Only then add a ${prefix} commit. ` +
    `Do not write documentation only to answer this warning: when nothing is wrong or missing, ` +
    `nothing is to be done.`
  )
}

/**
 * The commits that change the behaviour, and the commits that document them.
 *
 * A commit with the documentation prefix documents its task and its project; a commit with
 * another prefix belongs to another area and changes nothing; a commit of a kind that keeps
 * the behaviour does not need a page.
 */
function splitCommits(
  commits: readonly LandedCommit[],
  documentation: DocumentationConfig,
  grammar: CommitFormatConfig,
): {
  readonly behaviour: readonly BehaviourCommit[]
  readonly documentedTasks: ReadonlySet<string>
  readonly documentedProjects: ReadonlySet<string>
} {
  const behaviour: BehaviourCommit[] = []
  const documentedTasks = new Set<string>()
  const documentedProjects = new Set<string>()

  for (const commit of commits) {
    const fields = parseHeaderFields(commit.subject, grammar)
    if (!fields) continue
    if (fields.prefix === documentation.prefix) {
      if (fields.task) documentedTasks.add(fields.task)
      if (fields.project) documentedProjects.add(fields.project)
      continue
    }
    if (fields.prefix !== undefined) continue
    if (!documentation.kinds.includes(fields.kind)) continue
    if (!fields.project) continue
    behaviour.push({
      sha: commit.sha,
      subject: commit.subject,
      project: fields.project,
      ...(fields.task ? { task: fields.task } : {}),
    })
  }

  return { behaviour, documentedTasks, documentedProjects }
}

/** The warning about the commits of one group. */
function warningOf(
  project: string,
  named: string,
  group: readonly BehaviourCommit[],
  documentation: DocumentationConfig,
): string {
  const count = group.length
  const lines = [
    `${count} commit${count === 1 ? "" : "s"} of ${project} ${count === 1 ? "changes" : "change"} behaviour, and no ${documentation.prefix} commit names ${named}:`,
    ...group.map((commit) => `  ${commit.sha.slice(0, 8)}  ${commit.subject}`),
    checkOf(project, documentation.prefix),
    `The documentation of the repository lives in: ${documentation.paths.join(", ")}`,
  ]
  return lines.join("\n")
}

/**
 * The warning about the commits of a landing that change the behaviour without a commit that
 * documents them.
 *
 * The warning names the commits per task when their headers name one, and per project of the
 * branch when they do not. It is the empty text when the commits need no page.
 */
export function documentationWarningOf(
  commits: readonly LandedCommit[],
  documentation: DocumentationConfig,
  grammar: CommitFormatConfig,
): string {
  const { behaviour, documentedTasks, documentedProjects } = splitCommits(
    commits,
    documentation,
    grammar,
  )

  const groups = new Map<string, Map<string, BehaviourCommit[]>>()
  for (const commit of behaviour) {
    const byTask = groups.get(commit.project) ?? new Map<string, BehaviourCommit[]>()
    const key = commit.task ?? ""
    const group = byTask.get(key) ?? []
    group.push(commit)
    byTask.set(key, group)
    groups.set(commit.project, byTask)
  }

  const warnings: string[] = []
  for (const [project, byTask] of groups) {
    for (const [task, group] of byTask) {
      if (task) {
        if (documentedTasks.has(task)) continue
      } else if (documentedProjects.has(project)) {
        continue
      }
      const named = task ? `their task {${task}}` : "their project"
      warnings.push(warningOf(project, named, group, documentation))
    }
  }
  return warnings.join("\n")
}

/** The commits of a range, with their subjects. */
export function landedCommitsOf(
  repoRoot: string,
  baseSha: string,
  landedSha: string,
): LandedCommit[] {
  let shas: string[]
  try {
    shas = git(repoRoot, ["rev-list", "--reverse", `${baseSha}..${landedSha}`])
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
  } catch {
    return []
  }
  return shas.map((sha) => {
    let subject = ""
    try {
      subject = git(repoRoot, ["log", "-1", "--format=%s", sha]).trim()
    } catch {
      subject = ""
    }
    return { sha, subject }
  })
}

/** What the warning of a landing needs to know. */
export interface LandingDocumentationOptions {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The commit the base branch was at when the landing published the work. */
  readonly baseSha: string
  /** The commit the landing landed. */
  readonly landedSha: string
}

/** The repository-relative files changed by one commit. */
function commitChangedFiles(repoRoot: string, sha: string): string[] {
  try {
    return git(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha])
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
  } catch {
    return []
  }
}

/** All repository-relative files changed across a landed commit range. */
function rangeChangedFiles(repoRoot: string, baseSha: string, landedSha: string): string[] {
  try {
    return git(repoRoot, ["diff", "--name-only", `${baseSha}..${landedSha}`])
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
  } catch {
    return []
  }
}

/**
 * The warning of a landing, or the empty text when the repository has nothing to say.
 *
 * A repository that declares no documentation configuration has no warning, and a repository
 * that declares no commit syntax has no headers to read. A configuration that cannot be read
 * is named in the warning: the landing still stands, but the reader learns that the warning
 * did not run.
 */
export function landingDocumentationWarning(options: LandingDocumentationOptions): string {
  try {
    const documentation = loadDocumentationConfig(options.repoRoot)
    if (!documentation) return ""
    const grammar = loadCommitFormatConfig(options.repoRoot)
    if (!grammar) return ""
    const commits = landedCommitsOf(options.repoRoot, options.baseSha, options.landedSha)
    const docWarning = documentationWarningOf(commits, documentation, grammar)
    const { behaviour } = splitCommits(commits, documentation, grammar)
    const behaviourFiles = behaviour.flatMap((commit) =>
      commitChangedFiles(options.repoRoot, commit.sha),
    )
    const allLandedFiles =
      behaviourFiles.length > 0
        ? rangeChangedFiles(options.repoRoot, options.baseSha, options.landedSha)
        : []
    const rizzdeckWarning = formatLandingRizzdeckWarning(
      findUntouchedRizzdecks(options.repoRoot, behaviourFiles, allLandedFiles),
    )
    return [docWarning, rizzdeckWarning].filter(Boolean).join("\n")
  } catch (err) {
    return `The missing-documentation warning could not read the configuration of the repository: ${err instanceof Error ? err.message : String(err)}`
  }
}

/**
 * Whether the missing-documentation warning is active for a repository.
 *
 * Always `false` when `commitFormat` is disabled: the warning reads the headers of the
 * commits, and without the commit syntax there are none to read.
 */
export function isDocumentationWarningEnabled(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isCommitFormatEnabled(cwd, env)) return false
  const features = loadFeatures(env)
  const localOverride = parseGitBool(gitConfigGet(cwd, "rattorney.documentationWarning"))
  return localOverride ?? features.documentationWarning
}
