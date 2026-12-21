/**
 * The fixtures of the marks of the context.
 *
 * They live in their own module so that the tests that prove the rows of the harness share
 * one way of reading the context specification of this project and one way of collecting the
 * real output of the commands that write the marks.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { MemoryStore } from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

/** The context specification of this project - the rows that the marks have to follow. */
export const CONTEXT_SPEC_PATH = join(PROJECT_ROOT, ".specify", "context.md")

/** A row of the table of the context sections. */
export interface SectionRow {
  /** The kind of the section. */
  readonly kind: string
  /** The commands that write the section. */
  readonly writtenWith: string
  /** The origin that the section holds. */
  readonly origin: string
}

/** A row of the table of the landmarks. */
export interface LandmarkRow {
  /** The kind of the landmark. */
  readonly kind: string
  /** The origin that the landmark situates. */
  readonly origin: string
  /** The place that the landmark takes in the output. */
  readonly place: string
  /** The landmarks that the landmark refers to. */
  readonly refersTo: string
}

/** The two tables of the context specification. */
export interface ContextSpec {
  readonly sections: readonly SectionRow[]
  readonly landmarks: readonly LandmarkRow[]
}

/** The name of a kind of the page, without the backticks that the page writes it in. */
function kindOf(cells: readonly string[], index: number): string {
  return (cells[index] ?? "").replace(/`/g, "")
}

/**
 * Read the tables of the context specification.
 *
 * The page is the truth the marks follow, so the test reads it instead of a copy of it: a row
 * that is added there has to be found by the test without a change of the test.
 */
export function readContextSpec(): ContextSpec {
  const lines = readFileSync(CONTEXT_SPEC_PATH, "utf8").split("\n")
  const sections: SectionRow[] = []
  const landmarks: LandmarkRow[] = []
  let table: "sections" | "landmarks" | undefined
  for (const line of lines) {
    if (line.startsWith("## ")) {
      const heading = line.slice(3).toLowerCase()
      table = heading.includes("context section")
        ? "sections"
        : heading.includes("landmark")
          ? "landmarks"
          : undefined
      continue
    }
    if (!table || !line.startsWith("|")) continue
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim())
    // The header row and the separator carry no kind; the rows of the page do.
    if (!cells[0]?.startsWith("`")) continue
    if (table === "sections") sections.push({ kind: kindOf(cells, 0), writtenWith: cells[1] ?? "", origin: cells[2] ?? "" })
    else {
      landmarks.push({
        kind: kindOf(cells, 0),
        origin: cells[2] ?? "",
        place: cells[3] ?? "",
        refersTo: cells[4] ?? "",
      })
    }
  }
  return { sections, landmarks }
}

/** One marked output of a command. */
export interface MarkedOutput {
  /** The name of the output - the command that wrote it. */
  readonly name: string
  /** The text the command wrote, marks and payload together. */
  readonly text: string
}

/** The outputs of the commands, with the ids that the tests need to name them. */
export interface ContextOutputs {
  readonly outputs: readonly MarkedOutput[]
  /** The request that the first reading raised. */
  readonly firstRequestId: string
  /** The request that the second reading raised and that continues the first one. */
  readonly continuedRequestId: string
  /** The request that the third reading decided about. */
  readonly decidedRequestId: string
  /** The request that the question waits for. */
  readonly questionRequestId: string
  /** The request that the verdict belongs to. */
  readonly verdictRequestId: string
  /** The task the commands of the tasks worked on. */
  readonly taskId: string
  /** The scratch repository the commit of the gate approved a tree of. */
  readonly repoPath: string
}

/** The session that the readings of the marks happen in. */
export const READ_SESSION = "ses_ctx_read"

/** The session that the question and the verdict happen in. */
export const QUESTION_SESSION = "ses_ctx_question"

/** The session that the commands of the tasks happen in. */
export const TASK_SESSION = "ses_ctx_task"

/** The project of the task that the commands of the tasks work on. */
export const TASK_PROJECT = "demo"

/** Run a git command in a directory. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A scratch repository with one commit on `main` - the commit the gate approves a tree of. */
function initScratchRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-marks-")))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test User"])
  git(dir, ["config", "user.email", "test@localhost"])
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

/** The id of the request that a reading raised. */
function raisedId(text: string): string {
  const payload = parseMarkedJson<{ raisedIds?: string[] }>(text)
  return payload.raisedIds?.[0] ?? ""
}

/**
 * Collect the real output of every command that writes the marks.
 *
 * The commands run against a store of their own, so the collection never touches the store of
 * the machine: a test that proves the form of a mark may not write into the records of Simon.
 */
export async function collectMarkedOutputs(): Promise<ContextOutputs> {
  const store = new MemoryStore()
  const outputs: MarkedOutput[] = []
  const run = async (name: string, argv: string[]): Promise<string> => {
    const res = await runCliCapture(argv, store)
    outputs.push({ name, text: res.out })
    return res.out
  }
  const read = async (session: string, text: string): Promise<void> => {
    await run(`${session}-prompt`, ["request", "prompt", "--session", session, "--text", text])
  }
  const raise = async (
    session: string,
    name: string,
    facts: string,
    extra: object,
  ): Promise<string> => {
    await read(session, `The message of ${facts}.`)
    const output = await run(
      name,
      ["request", "reading", "--session", session, "--json", JSON.stringify({ facts, ...extra })],
    )
    return raisedId(output)
  }

  // The reading that raises the first request.
  const firstRequestId = await raise(READ_SESSION, "reading", "the first message", {
    requests: [
      {
        title: "the first request",
        "requested-action": "do the first thing",
        "expected-result": "the first thing is done",
      },
    ],
  })

  // The reading that raises a request that continues the first one.
  const continuedRequestId = await raise(READ_SESSION, "reading-continues", "the second message", {
    requests: [
      {
        title: "the continued request",
        "requested-action": "do the second thing",
        "expected-result": "the second thing is done",
        continues: firstRequestId,
      },
    ],
  })

  // The reading that decides about the first request.
  await read(READ_SESSION, "The message of the third message.")
  const decision = await run("reading-decision", [
    "request",
    "reading",
    "--session",
    READ_SESSION,
    "--json",
    JSON.stringify({
      facts: "the third message",
      decisions: [{ request: firstRequestId, kind: "accepted" }],
    }),
  ])
  const decidedRequestId = parseMarkedJson<{ appliedDecisions?: string[] }>(decision).appliedDecisions?.[0] ?? ""

  // The question that waits for the answer of Simon.
  const questionRequestId = await raise(QUESTION_SESSION, "reading-question", "the question", {
    requests: [
      {
        title: "the request of the question",
        "requested-action": "answer the question",
        "expected-result": "the question is answered",
      },
    ],
  })
  await run("question", [
    "request",
    "clarify",
    "--session",
    QUESTION_SESSION,
    "--request",
    questionRequestId,
    "--question",
    "Which way is the right one?",
  ])

  // The validation that records a verdict on a request.
  const verdictRequestId = await raise(QUESTION_SESSION, "reading-verdict", "the verdict", {
    requests: [
      {
        title: "the request of the verdict",
        "requested-action": "do the work",
        "expected-result": "the work is done",
      },
    ],
  })
  await run("verdict", [
    "request",
    "validation",
    "--session",
    QUESTION_SESSION,
    "--request",
    verdictRequestId,
    "--verdict",
    "completed",
    "--expected-result",
    "the work is done",
    "--evidence",
    "the tests pass",
    "--paths",
    "a.txt",
  ])

  // The closing of a request.
  const closingRequestId = await raise(QUESTION_SESSION, "reading-closing", "the closing", {
    requests: [
      {
        title: "the request that is closed",
        "requested-action": "close the request",
        "expected-result": "the request is closed",
      },
    ],
  })
  await run("request-close", [
    "request",
    "close",
    "--kind",
    "accepted",
    "--ids",
    closingRequestId,
  ])

  // The listing of the records of the session.
  await run("request-listing", ["request", "open", "--session", QUESTION_SESSION])

  // The commands of the tasks.
  const created = await run("task-create", [
    "task",
    "create",
    "--project",
    TASK_PROJECT,
    "--title",
    "the task of the marks",
    "--body",
    "the body of the task",
    "--verify",
    "the check of the task",
  ])
  const taskId = parseMarkedJson<{ id: string }>(created).id
  await run("task-claim", ["task", "claim", taskId, "--session", TASK_SESSION])
  await run("task-note", ["task", "note", taskId, "--text", "a note about the task", "--kind", "info"])
  // The writes of a claimed task are fenced by the claim, so they carry its session.
  await run("task-check", [
    "task",
    "verify",
    taskId,
    "--index",
    "1",
    "--status",
    "passed",
    "--comment",
    "the check passes",
    "--session",
    TASK_SESSION,
  ])
  await run("task-show", ["task", "show", taskId])
  await run("task-history", ["task", "history", taskId])
  await run("task-listing", ["task", "list", "--project", TASK_PROJECT])
  await run("task-close", ["task", "close", taskId, "--session", TASK_SESSION])

  // The commit that the gate approves a tree of.
  const repoPath = initScratchRepo()
  const sha = git(repoPath, ["rev-parse", "HEAD"]).trim()
  await run("commit", [
    "commit",
    "approve",
    "--repo",
    repoPath,
    "--from",
    sha,
    "--request",
    verdictRequestId,
    "--session",
    QUESTION_SESSION,
    "--allow-unvalidated",
  ])
  // The hooks of the commit, in the order of git: the gate hands the approval on, and the hook
  // after the commit decides the validated request it was approved for.
  await run("pre-commit", ["hook", "pre-commit", "--repo", repoPath])
  await run("post-commit", ["hook", "post-commit", "--repo", repoPath])

  return {
    outputs,
    firstRequestId,
    continuedRequestId,
    decidedRequestId,
    questionRequestId,
    verdictRequestId,
    taskId,
    repoPath,
  }
}
