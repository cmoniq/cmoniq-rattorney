import { levelOf, type LevelNode } from "./levels.js"

/**
 * The flags the group of the tasks reads before it dispatches.
 *
 * The session names the session that holds a claim and the named tasks are resolved to their
 * full ids before any subcommand runs, so every subcommand of the group takes them.
 */
const TASK_GROUP_FLAGS = ["--session", "--blocked-by", "--conflicts-with"]

/**
 * The levels of the tasks.
 *
 * The words of the group and of its subcommands live here, so that the usage of a level
 * and the refusal of an unknown word speak about the same words.
 */
export const TASK_LEVEL: LevelNode = levelOf(
  "task",
  "the tasks of the work",
  "<subcommand> [options]",
  [],
  [
    levelOf(
      "create",
      "open a task with its checklist",
      "--project <id> --title \"<title>\" [--status backlog|open|ongoing|blocked] [--chain <name>] [--tags \"<t1,t2>\"] [--blocked-by \"<id1,id2>\"] [--conflicts-with \"<id1,id2>\"] [--requirements \"<id1,id2>\"] [--verify \"<check>\"] [--body \"<md>\" | --body-file <path> | --stdin] [--batch-model <model> --room-estimate <share>] [--task-focus '<json>'] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--handoff-to agent|human --handoff-summary \"<text>\" [--handoff-host <name>] [--handoff-after <ts>]]",
      [
        ...TASK_GROUP_FLAGS,
        "--project",
        "--title",
        "--status",
        "--chain",
        "--tags",
        "--requirements",
        "--verify",
        "--body",
        "--body-file",
        "--stdin",
        "--batch-model",
        "--room-estimate",
        "--task-focus",
        "--wake-after",
        "--wake-cue",
        "--handoff-to",
        "--handoff-summary",
        "--handoff-host",
        "--handoff-after",
        "--json",
        "--as-json",
      ],
    ),
    levelOf(
      "list",
      "the tasks of a project",
      "[--session <id>] [--project <id>] [--status \"<s1,s2>\"] [--effective \"<e1,e2>\"] [--chain <name>] [--tags \"<t1,t2>\"] [--handoff-to agent|human] [--host <name>] [--all] [--json]",
      [...TASK_GROUP_FLAGS, "--project", "--status", "--effective", "--chain", "--tags", "--handoff-to", "--host", "--all", "--json", "--as-json"],
    ),
    levelOf(
      "maintenance",
      "plan the opportunistic maintenance of the idle projects",
      "[--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]",
      [
        ...TASK_GROUP_FLAGS,
        "--create",
        "--project",
        "--model",
        "--room-estimate",
        "--limit",
        "--cooldown-hours",
        "--min-commits",
      ],
    ),
    levelOf(
      "ready",
      "the tasks that can be worked on now",
      "[--session <id>] [--project <id>] [--chain <name>] [--tags \"<t1,t2>\"] [--host <name>] [--ignore-room-plan] [--json]",
      [...TASK_GROUP_FLAGS, "--project", "--chain", "--tags", "--host", "--ignore-room-plan", "--json", "--as-json"],
    ),
    levelOf(
      "show",
      "one task in full",
      "<id> [--session <id>] [--md] [--diff --since <time>] [--json]",
      [...TASK_GROUP_FLAGS, "--md", "--diff", "--since", "--json", "--as-json"],
    ),
    levelOf(
      "history",
      "every earlier version of a task",
      "<id> [--md] [--json]",
      [...TASK_GROUP_FLAGS, "--md", "--json", "--as-json"],
    ),
    levelOf(
      "supersede-attempt",
      "record a reviewed replacement without closing the task",
      "<id> --commit <sha> --by <sha> --reason <text> --session <id>",
      [...TASK_GROUP_FLAGS, "--commit", "--by", "--reason"],
    ),
    levelOf(
      "delivery",
      "save the next delivery step for a claimed task",
      "<id> --session <id> --attempt <n> --record <json>",
      [...TASK_GROUP_FLAGS, "--attempt", "--record"],
    ),
    levelOf(
      "confirm-delivery",
      "confirm by hand that the post-landing steps of a landed task were repaired",
      "<id> --reason <text> --session <id>",
      [...TASK_GROUP_FLAGS, "--reason"],
    ),
    levelOf(
      "record-merge",
      "record the ordered base-branch commits of a merged pull request on a task",
      "<id> --commits <sha1,sha2,...> [--landed-sha <sha>] [--pr <n>] [--branch <name>] [--worktree <path>] [--head-sha <sha>] [--session <id>]",
      [...TASK_GROUP_FLAGS, "--commits", "--landed-sha", "--pr", "--branch", "--worktree", "--head-sha"],
    ),
    levelOf(
      "claim",
      "take a task for a session",
      "<id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff] [--parallel]",
      [...TASK_GROUP_FLAGS, "--worktree", "--branch", "--lease-min", "--ignore-handoff", "--parallel"],
    ),
    levelOf(
      "renew",
      "extend the lease of a claimed task",
      "<id> [--session <id>] [--lease-min <n>]",
      [...TASK_GROUP_FLAGS, "--lease-min"],
    ),
    levelOf(
      "release",
      "give a claimed task back",
      "<id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary \"<text>\" [--handoff-host <name>] [--handoff-after <ts>] [--note \"<md>\"] [--status open|backlog|blocked]]",
      [
        ...TASK_GROUP_FLAGS,
        "--force",
        "--handoff-to",
        "--handoff-summary",
        "--handoff-host",
        "--handoff-after",
        "--note",
        "--status",
      ],
    ),
    levelOf(
      "handoff",
      "record a structured handoff, append a handoff note, and release any active claim",
      "<id> --to agent|human --summary \"<text>\" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note \"<md>\"] [--status open|backlog|blocked] [--session <id>] [--force]",
      [...TASK_GROUP_FLAGS, "--to", "--summary", "--host", "--after", "--note", "--status", "--force"],
    ),
    levelOf(
      "update",
      "move a task to another state or update its content",
      "<id> [--title \"<title>\"] [--body \"<md>\" | --body-file <path> | --stdin] [--project <id>] [--chain <name> | --clear-chain] [--tags \"<t1,t2>\" | --clear-tags | --add-tag \"<t1,t2>\" | --remove-tag \"<t1,t2>\"] [--blocked-by \"<id1,id2>\" | --clear-blocked-by] [--conflicts-with \"<id1,id2>\" | --clear-conflicts-with] [--expect \"<old1,old2|none>\"] [--requirements \"<id1,id2>\"] [--status backlog|open|ongoing|blocked] [--batch-model <model> --room-estimate <share>] [--task-focus '<json>'] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up] [--handoff-to agent|human --handoff-summary \"<text>\" [--handoff-host <name>] [--handoff-after <ts>] | --clear-handoff]",
      [
        ...TASK_GROUP_FLAGS,
        "--title",
        "--body",
        "--body-file",
        "--stdin",
        "--project",
        "--chain",
        "--clear-chain",
        "--tags",
        "--clear-tags",
        "--add-tag",
        "--remove-tag",
        "--clear-blocked-by",
        "--clear-conflicts-with",
        "--expect",
        "--requirements",
        "--status",
        "--batch-model",
        "--room-estimate",
        "--task-focus",
        "--wake-after",
        "--wake-cue",
        "--clear-wake-up",
        "--handoff-to",
        "--handoff-summary",
        "--handoff-host",
        "--handoff-after",
        "--clear-handoff",
      ],
    ),
    levelOf(
      "snooze",
      "snooze (or unsnooze) a waiting task's wake-up trigger",
      "<id> (--until <YYYY-MM-DD> | --clear)",
      [...TASK_GROUP_FLAGS, "--until", "--clear"],
    ),
    levelOf(
      "focus-step",
      "conclude or skip the active focus step of a task",
      '<id> --action conclude|skip [--step <1-based>] [--evidence "<text>"] [--reason "<text>"]',
      [...TASK_GROUP_FLAGS, "--action", "--step", "--evidence", "--reason"],
    ),
    levelOf(
      "plan",
      "write the room plan of one or more batch tasks",
      "<id> --json '<room plan>' | --batch [--json '<array>']",
      [...TASK_GROUP_FLAGS, "--json", "--batch"],
    ),
    levelOf(
      "verify",
      "record the state of a check of a task",
      "<id> [--revision <sha>] (--index <1-based> | --check \"<exact>\") --status passed|failed|skipped|pending [--comment \"<comment>\"]",
      [...TASK_GROUP_FLAGS, "--index", "--check", "--status", "--comment", "--revision"],
    ),
    levelOf(
      "rename-check",
      "rename a check of a task",
      "<id> (--index <1-based> | --check \"<exact>\") --new-check \"<new text>\"",
      [...TASK_GROUP_FLAGS, "--index", "--check", "--new-check"],
    ),
    levelOf(
      "note",
      "append a note to a task",
      "<id> --text \"<md>\" [--kind handoff|problem|info|decision] [--approval-id <id> --content-hash <sha256>]",
      [...TASK_GROUP_FLAGS, "--text", "--kind", "--approval-id", "--content-hash"],
    ),
    levelOf(
      "link",
      "attach, update, or remove external artifact links on a task",
      "<set|remove> <id> [options]",
      [],
      [
        levelOf(
          "set",
          "upsert an external link on a task by key",
          "<id> --key <key> --kind pr|review|ci|doc|other --label \"<label>\" --url <http(s)-url> [--state open|pending|approved|merged|closed|failed] [--session <id>] [--force]",
          [...TASK_GROUP_FLAGS, "--key", "--kind", "--label", "--url", "--state", "--force", "--json", "--as-json"],
        ),
        levelOf(
          "remove",
          "remove an external link from a task by key",
          "<id> --key <key> [--session <id>] [--force]",
          [...TASK_GROUP_FLAGS, "--key", "--force", "--json", "--as-json"],
        ),
      ],
    ),
    levelOf("edit", "edit the body of a task", "<id>", [...TASK_GROUP_FLAGS]),
    levelOf(
      "close",
      "close a task",
      "<id> [--resolution completed|dropped|declined|superseded] [--force]",
      [...TASK_GROUP_FLAGS, "--resolution", "--force"],
    ),
    levelOf(
      "export",
      "write the tasks to a directory",
      "[--dir <out-dir>] [--status \"<s1,s2>\"]",
      [...TASK_GROUP_FLAGS, "--dir", "--status"],
    ),
  ],
)
