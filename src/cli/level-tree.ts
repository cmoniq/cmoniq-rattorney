import { BOOLEAN_FLAGS } from "./args.js"
import { HELP_TEXT } from "./help.js"
import { levelOf, type LevelNode } from "./levels.js"
import {
  CHARTER_LEVEL,
  COMMIT_LEVEL,
  CONFIG_LEVEL,
  CONFLICT_LEVEL,
  HELP_LEVEL,
  HOOK_LEVEL,
  IDE_LEVEL,
  MCP_LEVEL,
  SERVE_LEVEL,
  SYNC_LEVEL,
  UI_LEVEL,
} from "./level-tree-gate.js"
import { REQUEST_LEVEL } from "./level-tree-request.js"
import {
  DOCTOR_LEVEL,
  INIT_LEVEL,
  PRODUCT_FEEDBACK_LEVEL,
  TELEMETRY_LEVEL,
  UNINSTALL_LEVEL,
  UPDATE_LEVEL,
} from "./level-tree-lifecycle.js"
import { LAND_LEVEL, WORKTREE_LEVEL } from "./level-tree-worktree.js"
import { PRIMARY_LEVEL } from "./level-tree-primary.js"
import { SKILLS_LEVEL } from "./level-tree-skills.js"
import { TASK_LEVEL } from "./level-tree-task.js"
import { INCIDENT_LEVEL, MEMORY_LEVEL, STORE_LEVEL } from "./level-tree-work.js"

/** The commands of the tool, in the order of the help. */
const COMMANDS: readonly LevelNode[] = [
  REQUEST_LEVEL,
  MCP_LEVEL,
  SERVE_LEVEL,
  UI_LEVEL,
  TASK_LEVEL,
  INCIDENT_LEVEL,
  MEMORY_LEVEL,
  STORE_LEVEL,
  SYNC_LEVEL,
  CONFLICT_LEVEL,
  COMMIT_LEVEL,
  HOOK_LEVEL,
  CONFIG_LEVEL,
  CHARTER_LEVEL,
  SKILLS_LEVEL,
  WORKTREE_LEVEL,
  LAND_LEVEL,
  PRIMARY_LEVEL,
  INIT_LEVEL,
  UPDATE_LEVEL,
  DOCTOR_LEVEL,
  UNINSTALL_LEVEL,
  TELEMETRY_LEVEL,
  PRODUCT_FEEDBACK_LEVEL,
  IDE_LEVEL,
  HELP_LEVEL,
]

/** The level of the feedback of a requirement, the one word of the pilot that is its own. */
const FEEDBACK_LEVEL: LevelNode = levelOf(
  "feedback",
  "the feedback of a requirement",
  "<SRQ-ID> [--kind requirement|alignment|proposal] [--root <dir>]",
  ["--kind", "--root"],
)

/**
 * The level of the pilot of reqflect.
 *
 * The pilot runs the command of rattorney unchanged, so its words are the words of the
 * tool - and the feedback of a requirement, which is its own.
 */
const REQFLECT_LEVEL: LevelNode = levelOf(
  "reqflect",
  "the pilot of reqflect",
  "<command> [options]",
  [],
  [...COMMANDS.filter((cmd) => cmd.name !== "feedback"), FEEDBACK_LEVEL],
)

/**
 * The levels of the command line of the tool.
 *
 * The root is the tool itself: its usage is the help it ships.
 */
export const RATTORNEY_LEVELS: LevelNode = levelOf(
  "rattorney",
  "the request contract of the work",
  HELP_TEXT,
  ["--version", "-v"],
  [...COMMANDS, REQFLECT_LEVEL],
)

/** Collect the flags of a level and of the levels below it. */
function collectFlags(level: LevelNode, into: Set<string>): void {
  for (const flag of level.flags) into.add(flag)
  for (const child of level.children) collectFlags(child, into)
}

const allFlags = new Set<string>()
collectFlags(RATTORNEY_LEVELS, allFlags)

/**
 * The flags of the tool that take a value.
 *
 * The flags that take a value are the ones the parser of the tool does not read as a
 * switch: the two lists are the same knowledge, so the tree derives the one from the
 * other.
 */
export const RATTORNEY_VALUE_FLAGS: readonly string[] = [...allFlags].filter(
  (flag) => flag.startsWith("--") && !BOOLEAN_FLAGS.has(flag.slice(2)),
)
