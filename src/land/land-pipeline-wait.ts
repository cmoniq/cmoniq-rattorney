import { loadFeatures } from "../charter/config.js"
import { gitCommonDir } from "../hooks/git-checkout.js"
import { git } from "../hooks/git-commands.js"
import { askCommandSource } from "./land-pipeline-command.js"
import { askForgeSource } from "./land-pipeline-forge.js"
import {
  DEFAULT_LABEL,
  readPipelineConfig,
  type PipelineCheck,
  type PipelineConfig,
} from "./land-pipeline-config.js"
import { waitForPipeline, type PipelineAnswer, type PipelineOutcome } from "./land-pipeline.js"

/**
 * The wait of a landing for the status of the landed commit (SRQ-RAT-166).
 *
 * The wait happens only when the user turns the feature on and the repository names a
 * source: a repository that carries no pipeline configuration asks for no pipeline, and the
 * landing says nothing about it.
 */

/** How long one question to the source may take, in seconds. */
export const SOURCE_TIMEOUT_SECONDS = 10

/** The wait of a landing for the status of the landed commit. */
export type PipelineWait = (sha: string) => Promise<readonly PipelineOutcome[]>

/** What the wait of a repository needs to know. */
export interface PipelineWaitSetup {
  /** The root of the repository. */
  readonly repoRoot: string
  /** The remote the landing pushes to. */
  readonly remote: string
  /** The environment the features and the token of the forge are read from. */
  readonly env: NodeJS.ProcessEnv
}

/**
 * The repository of a remote, as `owner/name`.
 *
 * The name of the repository is part of the question to the source, so it comes from the
 * remote the landing pushes to - no repository is named in the code.
 */
export function repositoryOfRemoteUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "")
  if (trimmed === "") return ""

  let pathPart = trimmed
  if (trimmed.includes("://")) {
    try {
      pathPart = new URL(trimmed).pathname
    } catch {
      return ""
    }
  } else {
    const scp = /^[^/]+:([^/].*)$/.exec(trimmed)
    if (scp) pathPart = scp[1] ?? ""
  }

  const segments = pathPart.split("/").filter((part) => part !== "")
  if (segments.length < 2) return ""
  const name = (segments[segments.length - 1] ?? "").replace(/\.git$/, "")
  const owner = segments[segments.length - 2] ?? ""
  if (owner === "" || name === "") return ""
  return `${owner}/${name}`
}

/** The repository of the remote of the landing; empty when the remote names none. */
function repositoryOfRemote(repoRoot: string, remote: string): string {
  try {
    return repositoryOfRemoteUrl(git(repoRoot, ["remote", "get-url", remote]))
  } catch {
    return ""
  }
}

/** The message of the landed commit; empty when it cannot be read. */
function commitMessageOf(gitDir: string, sha: string): string {
  try {
    return git(gitDir, ["--git-dir", gitDir, "log", "-1", "--format=%B", sha])
  } catch {
    return ""
  }
}

/** The answer of a source that could not be asked. */
function unknownOutcome(detail: string): PipelineOutcome {
  return { context: "", label: DEFAULT_LABEL, state: "unknown", detail, waitedSeconds: 0 }
}

/** Ask the source of the configuration about one status of the landed commit. */
async function askSource(
  config: PipelineConfig,
  check: PipelineCheck,
  commit: string,
  repository: string,
  env: NodeJS.ProcessEnv,
): Promise<PipelineAnswer | undefined> {
  const timeoutMs = SOURCE_TIMEOUT_SECONDS * 1000
  if (config.source.kind === "command") {
    return askCommandSource({
      command: config.source.command,
      commit,
      context: check.context,
      repository,
      timeoutMs,
    })
  }
  return askForgeSource({
    url: config.source.url,
    commit,
    context: check.context,
    repository,
    tokenEnv: config.source.tokenEnv,
    timeoutMs,
    env,
  })
}

/**
 * The wait of a landing for the status of the landed commit.
 *
 * The answer is `undefined` when the feature is off or when the repository names no source:
 * then no landing waits. A configuration that cannot be read is not a refusal of the landing
 * - the status of the pipeline is unknown, and the landing says why.
 */
export function pipelineWaitOf(setup: PipelineWaitSetup): PipelineWait | undefined {
  if (!loadFeatures(setup.env).pipelineWait) return undefined

  let config: PipelineConfig | undefined
  try {
    config = readPipelineConfig(setup.repoRoot)
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    return () => Promise.resolve([unknownOutcome(detail)])
  }
  if (config === undefined) return undefined

  const repository = repositoryOfRemote(setup.repoRoot, setup.remote)
  const commonDir = gitCommonDir(setup.repoRoot)
  return async (sha: string) => {
    if (repository === "") {
      return [
        unknownOutcome(
          `the remote ${setup.remote} names no repository, so the status of the commit cannot be asked for`,
        ),
      ]
    }
    return waitForPipeline({
      checks: config.checks,
      commit: sha,
      commitMessage: commitMessageOf(commonDir, sha),
      waitSeconds: config.waitSeconds,
      pollSeconds: config.pollSeconds,
      ask: (check) => askSource(config, check, sha, repository, setup.env),
    })
  }
}
