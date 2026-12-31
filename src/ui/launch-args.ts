import { isHandoffFuture, isHandoffHuman } from "../core/task-handoff.js"
import { deriveShortTaskId } from "../core/task-short-id.js"
import { isClaimActive, type Task } from "../core/work-model.js"

/** Canonical identifiers for supported interactive agentic IDEs. */
export const SUPPORTED_LAUNCH_IDE_IDS = ["opencode", "claude-code", "antigravity", "codex"] as const
export type LaunchIdeId = (typeof SUPPORTED_LAUNCH_IDE_IDS)[number]

/** Neutral reasoning effort levels supported across agentic IDE CLIs. */
export const SUPPORTED_LAUNCH_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export type LaunchEffort = (typeof SUPPORTED_LAUNCH_EFFORTS)[number]

/** Neutral execution / permission modes mapped to each IDE's native CLI flags. */
export const SUPPORTED_LAUNCH_MODES = ["default", "accept-edits", "auto", "plan"] as const
export type LaunchMode = (typeof SUPPORTED_LAUNCH_MODES)[number]

export interface LaunchSessionOptions {
  readonly model?: string
  readonly effort?: LaunchEffort
  readonly mode?: LaunchMode
  readonly extraInstructions?: string
  readonly promptOverride?: string
}

export interface LaunchIdeCapabilities {
  readonly supportsModel: boolean
  readonly efforts: readonly LaunchEffort[]
  readonly modes: readonly LaunchMode[]
}

export interface IdeSpec {
  readonly id: LaunchIdeId
  readonly label: string
  readonly shortLabel: string
  readonly defaultCommand: string
  readonly subscriptionId: string
  readonly capabilities: LaunchIdeCapabilities
  readonly buildArgs: (prompt: string, cwd: string, options?: LaunchSessionOptions) => readonly string[]
}

function claudePermissionMode(mode: LaunchMode | undefined): string | undefined {
  switch (mode) {
    case "accept-edits":
      return "acceptEdits"
    case "auto":
      return "auto"
    case "plan":
      return "plan"
    default:
      return undefined
  }
}

function codexSandboxMode(mode: LaunchMode | undefined): string | undefined {
  switch (mode) {
    case "plan":
      return "read-only"
    case "accept-edits":
      return "workspace-write"
    case "auto":
      return "danger-full-access"
    default:
      return undefined
  }
}

export const IDE_SPECS: readonly IdeSpec[] = [
  {
    id: "opencode",
    label: "OpenCode",
    shortLabel: "OC",
    defaultCommand: "opencode",
    subscriptionId: "minimax",
    capabilities: {
      supportsModel: true,
      efforts: [],
      modes: ["default", "auto"],
    },
    buildArgs: (prompt, cwd, options) => {
      const model = options?.model?.trim()
      if (model) {
        return ["mini", "--model", model, "--prompt", prompt]
      }
      const args: string[] = []
      if (options?.mode === "auto") args.push("--auto")
      args.push("--prompt", prompt, cwd)
      return args
    },
  },
  {
    id: "claude-code",
    label: "Claude Code",
    shortLabel: "Claude",
    defaultCommand: "claude",
    subscriptionId: "claude",
    capabilities: {
      supportsModel: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      modes: ["default", "accept-edits", "auto", "plan"],
    },
    buildArgs: (prompt, _cwd, options) => {
      const args: string[] = []
      const model = options?.model?.trim()
      if (model) args.push("--model", model)
      if (options?.effort) args.push("--effort", options.effort)
      const permMode = claudePermissionMode(options?.mode)
      if (permMode) args.push("--permission-mode", permMode)
      args.push(prompt)
      return args
    },
  },
  {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "AGY",
    defaultCommand: "agy",
    subscriptionId: "google",
    capabilities: {
      supportsModel: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      modes: ["default", "accept-edits", "auto", "plan"],
    },
    buildArgs: (prompt, _cwd, options) => {
      const args: string[] = []
      const model = options?.model?.trim()
      if (model) args.push("--model", model)
      if (options?.effort) args.push("--effort", options.effort)
      if (options?.mode && options.mode !== "default") args.push("--mode", options.mode)
      args.push("--prompt-interactive", prompt)
      return args
    },
  },
  {
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    defaultCommand: "codex",
    subscriptionId: "openai",
    capabilities: {
      supportsModel: true,
      efforts: ["low", "medium", "high", "xhigh"],
      modes: ["default", "accept-edits", "auto", "plan"],
    },
    buildArgs: (prompt, _cwd, options) => {
      const args: string[] = []
      const model = options?.model?.trim()
      if (model) args.push("--model", model)
      if (options?.effort && options.effort !== "max") {
        args.push("-c", `model_reasoning_effort=${options.effort}`)
      }
      const sandbox = codexSandboxMode(options?.mode)
      if (sandbox) args.push("--sandbox", sandbox)
      args.push(prompt)
      return args
    },
  },
]

/**
 * Constant static bash wrapper: executes positional argv (`"$@"`) inside an interactive shell
 * so user PATH/env (`~/.bashrc`) are available while keeping task strings 100% outside shell parsing,
 * then always holds the terminal window open after exit (0 or non-zero) so the operator can inspect results.
 */
export const INTERACTIVE_EXEC_SCRIPT =
  '"$@"; status=$?; printf \'\\n[rattorney] %s exited with status %s. Press Enter to close.\\n\' "$1" "$status"; read -r _'

/**
 * Constant static Node wrapper for platforms without `bash` (e.g. native Windows `wt.exe`):
 * spawns positional argv directly (or via `ComSpec /d /s /c` with double-escaped batch quoting for
 * `.cmd`/`.bat` shims on Windows) with zero shell interpolation and holds the window open until Enter.
 */
export const NODE_EXEC_KEEP_OPEN_SCRIPT =
  'const {spawnSync}=require("node:child_process"),{readSync}=require("node:fs");const [b,...a]=process.argv.slice(1);const isWinBatch=process.platform==="win32"&&/\\.(?:cmd|bat)$/i.test(b);const escArg=(v)=>{if(/[\\r\\n\\0]/.test(v))throw new Error("REFUSED: control character in Windows batch argument");let e=v.replace(/(\\\\*)"/g,"$1$1\\\\\\"").replace(/(\\\\*)$/,"$1$1");e=\'"\'+e+\'"\';return e.replace(/([()%!^"<>&|])/g,"^$1").replace(/([()%!^"<>&|])/g,"^$1")};let r;try{if(isWinBatch){if(/[\\r\\n\\0]/.test(b))throw new Error("REFUSED: control character in Windows batch path");const line=\'"\'+[b.replace(/([()%!^"<>&|;,= ])/g,"^$1"),...a.map(escArg)].join(" ")+\'"\';r=spawnSync(process.env.ComSpec||"cmd.exe",["/d","/s","/c",line],{stdio:"inherit",windowsVerbatimArguments:true})}else{r=spawnSync(b,a,{stdio:"inherit"})}}catch(err){r={error:err}}const s=r.error?r.error.message:(r.status??r.signal??1);process.stdout.write("\\n[rattorney] "+b+" exited with status "+s+". Press Enter to close.\\n");try{readSync(0,Buffer.alloc(1),0,1,null)}catch{}'

export function isLaunchIdeId(value: unknown): value is LaunchIdeId {
  return typeof value === "string" && (SUPPORTED_LAUNCH_IDE_IDS as readonly string[]).includes(value)
}

export function isLaunchEffort(value: unknown): value is LaunchEffort {
  return typeof value === "string" && (SUPPORTED_LAUNCH_EFFORTS as readonly string[]).includes(value)
}

export function isLaunchMode(value: unknown): value is LaunchMode {
  return typeof value === "string" && (SUPPORTED_LAUNCH_MODES as readonly string[]).includes(value)
}

function cleanSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
}

function formatHandoffPromptNote(task: Task): string {
  if (!task.handoff) return ""
  const hostPart = task.handoff.host ? ` @ ${task.handoff.host}` : ""
  const afterPart = task.handoff.after ? `, earliest resume: ${task.handoff.after}` : ""
  const summary = cleanSingleLine(task.handoff.summary)
  return ` Active structured handoff (to: ${task.handoff.to}${hostPart}${afterPart}): "${summary}".`
}

/** Build a clean initial prompt seeding an agent session for one or multiple combined rattorney tasks. */
export function buildTaskLaunchPrompt(
  taskOrTasks: Task | readonly Task[],
  extraInstructions?: string,
): string {
  const tasks = Array.isArray(taskOrTasks) ? taskOrTasks : [taskOrTasks]
  const extra = extraInstructions?.trim()
  const extraSuffix = extra ? `\n\nAdditional instructions: ${extra}` : ""

  if (tasks.length <= 1) {
    const task = tasks[0]!
    const shortId = deriveShortTaskId(task.id)
    const cleanTitle = cleanSingleLine(task.title)
    const chainPart = task.chain ? `, chain: ${task.chain}` : ""
    const handoffPart = formatHandoffPromptNote(task)
    return (
      `Claim and work on rattorney task ${shortId} (${task.id}): "${cleanTitle}" ` +
      `(project: ${task.project}, status: ${task.status}${chainPart}).` +
      handoffPart +
      ` Start by inspecting the full task details with rattorney (get_task / rattorney task show ${shortId}), ` +
      `claim it if unclaimed, review its linked requirements and verification checks, and follow the project handbook.` +
      extraSuffix
    )
  }

  const lines = tasks.map((task, idx) => {
    const shortId = deriveShortTaskId(task.id)
    const cleanTitle = cleanSingleLine(task.title)
    const chainPart = task.chain ? `, chain: ${task.chain}` : ""
    const handoffInline = task.handoff
      ? ` [handoff -> ${task.handoff.to}${task.handoff.host ? ` @ ${task.handoff.host}` : ""}: "${cleanSingleLine(task.handoff.summary)}"]`
      : ""
    return `${idx + 1}. ${shortId} (${task.id}): "${cleanTitle}" (project: ${task.project}, status: ${task.status}${chainPart})${handoffInline}`
  })
  const shortList = tasks.map((t) => deriveShortTaskId(t.id)).join(", ")
  return (
    `Work through these ${tasks.length} combined rattorney tasks in one coordinated session:\n` +
    `${lines.join("\n")}\n\n` +
    `Start by inspecting each task with rattorney (get_task / rattorney task show for ${shortList}), ` +
    `check dependencies between them, claim them cleanly, review linked requirements and verification checks, ` +
    `and follow the project handbook.` +
    extraSuffix
  )
}

/**
 * Inspect tasks being launched from the UI and return pre-launch claim and eligibility warnings.
 * Never mutates the store (`SRQ-RAT-213`); surfaces risks before or alongside launching an IDE session.
 */
export function collectLaunchTaskWarnings(
  tasks: readonly Task[],
  nowMs = Date.now(),
  allTasksById?: ReadonlyMap<string, Task>,
  localHost?: string,
): readonly string[] {
  const warnings: string[] = []
  const currentHost = localHost?.trim()
  for (const task of tasks) {
    const shortId = deriveShortTaskId(task.id)
    const claimActive = isClaimActive(task.claim, nowMs)

    if (task.veto) {
      const reasonSuffix = task.veto.reason ? ` (${cleanSingleLine(task.veto.reason)})` : ""
      warnings.push(`${shortId} carries a developer veto${reasonSuffix} — claims are refused until the veto is cleared.`)
    }

    if (task.status === "backlog") {
      warnings.push(`${shortId} is in backlog — claims are refused until its status is moved to open.`)
    } else if (task.status === "blocked") {
      warnings.push(`${shortId} is blocked — claims are refused until it is unblocked and moved to open.`)
    }

    if (isHandoffHuman(task.handoff)) {
      warnings.push(
        `${shortId} is handed off to a human (${cleanSingleLine(task.handoff!.summary)}) — agent claims are refused unless --ignore-handoff is passed.`,
      )
    }

    if (isHandoffFuture(task.handoff, nowMs) && task.handoff?.after) {
      warnings.push(
        `${shortId} carries a structured handoff scheduled for ${task.handoff.after} — claims are refused until due unless --ignore-handoff is passed.`,
      )
    }

    const targetHost = task.handoff?.host ?? task.delivery?.host
    if (currentHost && targetHost && targetHost !== currentHost) {
      warnings.push(
        `${shortId} targets host "${targetHost}" while this UI runs on "${currentHost}".`,
      )
    }

    const unresolvedCount = allTasksById
      ? task.blockedBy.filter((id) => allTasksById.get(id)?.status !== "resolved").length
      : task.blockedBy.length
    if (unresolvedCount > 0) {
      warnings.push(
        `${shortId} waits on ${unresolvedCount} unresolved predecessor${unresolvedCount === 1 ? "" : "s"} — claims are refused until predecessors resolve.`,
      )
    }

    if (claimActive && task.claim) {
      warnings.push(
        `${shortId} is already actively claimed by session "${task.claim.sessionId}" (lease until ${task.claim.leaseExpiresAt}).`,
      )
    }

    if (task.batch && task.status === "open" && !claimActive) {
      warnings.push(
        `${shortId} is an open batch task (${task.batch.model}) and stays unclaimed while the IDE boots — taskybara could claim it first.`,
      )
    }
  }
  return warnings
}

/** Build argv array for launching a terminal emulator running the IDE command without shell interpolation. */
export function buildTerminalLaunchArgs(
  terminalName: string,
  cwd: string,
  ideBinary: string,
  ideArgs: readonly string[],
  bashBinary: string | undefined,
  nodeBinary?: string,
): readonly string[] {
  const inner: readonly string[] = bashBinary
    ? [bashBinary, "-ic", INTERACTIVE_EXEC_SCRIPT, "rattorney-launch", ideBinary, ...ideArgs]
    : nodeBinary
      ? [nodeBinary, "-e", NODE_EXEC_KEEP_OPEN_SCRIPT, "--", ideBinary, ...ideArgs]
      : [ideBinary, ...ideArgs]
  const hasKeepOpenWrapper = Boolean(bashBinary || nodeBinary)

  switch (terminalName) {
    case "ghostty":
      return hasKeepOpenWrapper
        ? [`--working-directory=${cwd}`, "-e", ...inner]
        : [`--working-directory=${cwd}`, "--wait-after-command=true", "-e", ...inner]
    case "wezterm":
      return ["start", "--cwd", cwd, "--", ...inner]
    case "kitty":
      return ["--directory", cwd, ...inner]
    case "alacritty":
      return ["--working-directory", cwd, "-e", ...inner]
    case "gnome-terminal":
      return [`--working-directory=${cwd}`, "--", ...inner]
    case "wt":
      return ["-d", cwd, "--", ...inner]
    default:
      return ["-e", ...inner]
  }
}
