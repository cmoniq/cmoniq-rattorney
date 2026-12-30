/**
 * The help of the tool: every command it knows, with the flags it takes.
 *
 * The text lives in a module of its own: it is the list of the commands, and it grows
 * with them - the dispatcher stays the dispatcher.
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { AGENTIC_IDES } from "@cmoniq/cmoniq-ide-adapter"
import { MESSAGE_VIEW_USAGE } from "../core/message-view.js"
import { printResult } from "../logging/output.js"

/** How far above this module package.json may lie (source, dist/src, or dist/build-<id>/src). */
const MAX_PACKAGE_LEVELS_UP = 5

/** Read the package version from the nearest package.json above this module. */
function readPackageVersion(start: string = dirname(fileURLToPath(import.meta.url))): string {
  let current = start
  for (let level = 0; level <= MAX_PACKAGE_LEVELS_UP; level += 1) {
    const candidate = join(current, "package.json")
    if (existsSync(candidate)) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.length > 0) {
        return parsed.version
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error(`ERROR: package.json with a version field was not found above ${start}.`)
}

/** The version of rattorney, read from package.json so one file holds it. */
export const VERSION: string = readPackageVersion()

/**
 * The help of the tool.
 *
 * The text is exported: the usage of the tool is the usage of its own level, and the
 * level model prints it without knowing where it comes from.
 */
export const HELP_TEXT = `rattorney ${VERSION} — request-contract-attorney CLI

Usage:
  rattorney request prompt     --session <id> --text "<prompt>" [--repo <dir>]
  rattorney request reading    --session <id> (--json '<json>' | --stdin | --chat "<line>" [--facts ...] [--self-disclosure ...])
  rattorney request clarify    --session <id> [--request <id>] (--question "<text>" ... | --json '{"questions":[...]}' | --stdin)
  rattorney request question   --session <id> [--request <id>] [--question "<text>"] [--json '<json>' | --stdin]
  rattorney request validation --session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result "..."] [--evidence "..."] [--paths <a,b>] [--repo <dir>]
  rattorney request response   --session <id> --text "<response>"
  rattorney request status     [--session <id>]
  rattorney request session    [--session <id>] ${MESSAGE_VIEW_USAGE}
  rattorney request thread     [--session <id>] --request <id>
  rattorney request open       [--session <id>]
  rattorney request close      --kind accepted|superseded --ids <id1,id2> [--reason "..."]

  rattorney mcp [--repo <dir>] [--session <id>] [--require-session]   JSON-RPC 2.0 stdio MCP server

  rattorney serve [--host <addr>] [--port <n>] [--base-path <path>] [--read-token <token>] [--supervise-read-token <token>] [--supervise-token <token>] [--decide-token <token>]
                   Authenticated HTTP service: /health, /health/store, /mcp, /store/<op>,
                   /read/ongoing, /supervise/*, /decide/*, /work/*.
                   Needs RATTORNEY_API_TOKEN; the host, the port and the base path come
                   from RATTORNEY_HOST, RATTORNEY_PORT and RATTORNEY_BASE_PATH.
                   Optional narrow tokens: RATTORNEY_READ_TOKEN (/read/ongoing),
                   RATTORNEY_SUPERVISE_READ_TOKEN (GET /supervise/*),
                   RATTORNEY_SUPERVISE_TOKEN (/supervise/* read+write),
                   RATTORNEY_DECIDE_TOKEN (/decide/*). Run-issued work tokens are minted via
                   POST /work/tokens by the full service token.

  rattorney ui [--host <addr>] [--port <n>] [--no-open]
                   Read-only loopback task overview web UI (default http://127.0.0.1:4175/).
                   Serves GET/HEAD only (/healthz, /api/tasks, /api/tasks/<id>) and rejects
                   mutating HTTP methods with 405.

  rattorney task create   --project <id> --title "<title>" [--status backlog|open|ongoing|blocked] [--chain <name>] [--tags <t1,t2>] [--blocked-by <id1,id2>] [--requirements <id1,id2>] [--verify "<check>" ...] [--body "<md>" | --body-file <path> | --stdin] [--batch-model <model> --room-estimate <share>] [--task-focus '<json>'] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>]]
  rattorney task list     [--project <id>] [--status <s1,s2>] [--effective <e1,e2>] [--chain <name>] [--tags <t1,t2>] [--handoff-to agent|human] [--host <name>] [--all] (compact summaries; omits audit-plans unless --chain or --all)
  rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]  (the maintenance pass of the idle projects; a dry run without --create)
  rattorney task ready    [--project <id>] [--chain <name>] [--tags <t1,t2>] [--host <name>] [--ignore-room-plan]    (unblocked ready queue)
  rattorney task show     <id> [--md] [--diff --since <time>]                      (full record / Markdown / the changes after a time)
  rattorney task history  <id> [--md]                                             (the earlier versions, in the order of the changes)
  rattorney task supersede-attempt <id> --commit <sha> --by <sha> --reason <text> --session <id>
  rattorney task delivery <id> --session <id> --attempt <n> --record <json>
  rattorney task confirm-delivery <id> --reason <text> --session <id>   (the post-landing steps of a landed task were repaired by hand)
  rattorney task record-merge <id> --commits <sha1,sha2,...> [--landed-sha <sha>] [--pr <n>] [--branch <name>] [--head-sha <sha>] [--session <id>]
  rattorney task claim    <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff]
  rattorney task renew    <id> [--session <id>] [--lease-min <n>]
  rattorney task release  <id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] [--note "<md>"] [--status open|backlog|blocked]]
  rattorney task handoff  <id> --to agent|human --summary "<text>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note "<md>"] [--status open|backlog|blocked] [--session <id>] [--force]
  rattorney task update  <id> [--title "<title>"] [--body "<md>" | --body-file <path> | --stdin] [--project <id>] [--chain <name> | --clear-chain] [--tags <t1,t2> | --clear-tags | --add-tag <t1,t2> | --remove-tag <t1,t2>] [--blocked-by <id1,id2> | --clear-blocked-by] [--expect <old1,old2|none>] [--requirements <id1,id2>] [--status backlog|open|ongoing|blocked] [--batch-model <model> --room-estimate <share>] [--task-focus '<json>'] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] | --clear-handoff]
  rattorney task snooze  <id> (--until <YYYY-MM-DD> | --clear)                    (snooze or unsnooze a waiting task's wake-up trigger)
  rattorney task plan    <id> --json '<room plan>' | --batch [--json '<array>']       (room plan(s) of batch tasks, written by quotapus)
  rattorney task focus-step <id> --action conclude|skip [--step <1-based>] [--evidence "<text>"] [--reason "<text>"]
  rattorney task verify   <id> [--revision <sha>] (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]
  rattorney task rename-check <id> (--index <1-based> | --check "<exact>") --new-check "<new text>"
  rattorney task note     <id> --text "<md>" [--kind handoff|problem|info|decision] [--approval-id <id> --content-hash <sha256>]
  rattorney task edit     <id>                                                   ($EDITOR on the Markdown body)
  rattorney task close    <id> [--resolution completed|dropped|declined|superseded] [--force]
  rattorney task export   [--dir <out-dir>] [--status <...>]

  rattorney incident open   --project <id> --title "<title>" [--severity low|medium|high|critical] [--evidence "..."] [--tags <t1,t2>]
  rattorney incident list   [--project <id>] [--status <...>] [--tags <t1,t2>]     (compact summaries)
  rattorney incident show   <id>
  rattorney incident update <id> [--status investigating|mitigated|resolved] [--evidence "..."] [--root-cause "..."] [--link-task <taskId>] [--tags <t1,t2> | --clear-tags | --add-tag <t1,t2> | --remove-tag <t1,t2>]

  rattorney memory add      --title "<title>" (--body "<md>" | --body-file <path> | --stdin) [--kind decision|mechanism|preference|episode] [--date YYYY-MM-DD] [--tags a,b] [--id <id>] [--supersedes <id1,id2>]
  rattorney memory list     [--kind decision|mechanism|preference|episode] [--tags a,b] [--since <date>] [--until <date>] [--supersedes <id>] [--include-superseded] [--limit <n>] [--as-json]  (compact summaries; omits superseded by default)
  rattorney memory show     <id> [--as-json]                                     (the body, verbatim)
  rattorney memory search   "<text>" [--kind decision|mechanism|preference|episode] [--tags a,b] [--since <date>] [--until <date>] [--include-superseded] [--limit <n>] [--as-json]
  rattorney memory import   [--dir <dir>] [--index <n>] [--dry-run] [--include-readme]   (a Markdown corpus into the store)
  rattorney memory export   --out <folder>                                      (the store as a folder of Markdown)

  rattorney commit show          [--request <id>] [--repo <dir>] [--] [paths...]
  rattorney commit approve       [--request <id>] [--session <id>] [--from <sha>] [--all] [--allow-unvalidated] [--repo <dir>] [--] [paths...]
  rattorney commit attest        [--sha <sha>] [--request <id>] [--session <id>] [--repo <dir>]  (the agent attests the commit belongs to its request)
  rattorney commit check-ledger  [--sha <sha>] [--repo <dir>]
  rattorney commit check-tree    --tree <sha>                                     (the ledger holds this tree in any repository)
  rattorney commit ledger-entry  [--sha <sha>] [--repo <dir>]                     (the request and the session of the commit)

  rattorney hook pre-commit | pre-merge-commit | post-commit | pre-push  [--repo <dir>]
  rattorney hook commit-msg (<message-file> | --commit <sha>) [--repo <dir>] [--config <path>] [--force]
  rattorney hook install [--repo <dir>] [--local] [--no-seed] [--commit-msg | --no-commit-msg]

  rattorney config show [--json]
  rattorney config set [--requests true|false] [--tasks true|false] [--incidents true|false] [--memories true|false] [--reqcoon-lookup true|false] [--commit-gate true|false] [--commit-format true|false] [--worktrees true|false] [--pipeline-wait true|false] [--documentation-warning true|false] [--prompt-provenance true|false] [--json]
  rattorney config set <store.key> <value> [--json]
  rattorney config feature <name> <true|false> [--json]
  (with tools.rattorney.governedBy "self", a change of the configuration writes the skills again)
  rattorney config migrate [--apply] [--repo <dir>] [--json]

  rattorney charter init [--force] | show | render [--short] [--section scope|request-contract|commit-gate] | audit | validate
  rattorney store init | health

  rattorney skills sync   [--ide auto|none|${AGENTIC_IDES.join("|")}] [--dry-run] [--json]
                          compile the rizzdeck and write the skills into the skill folders of the IDEs
  rattorney skills check  [--ide <ides>] [--json]   whether the skill folders match the configuration
  rattorney skills render [--ide <ide>] [--skill <id>] [--json]   the compiled skills, nothing written

  rattorney worktree bootstrap [path] [--json]       copy the files of the primary checkout into a linked worktree
  rattorney worktree create <branch> [--path <dir>] [--from <ref>] [--session <id>] [--json]
  rattorney worktree session <session-id> [--from <ref>] [--json]  the worktree of a session on a branch of its own
  rattorney worktree list [--base <branch>] [--json]  list the linked worktrees, their session and their work
  rattorney worktree clean [--apply] [--untouched-age <seconds>] [--attention-age <seconds>] [--fail-on-attention] [--path <dir>] [--json]
                          remove landed, merged-in-base, untouched session, and empty taskybara worktrees (dry run without --apply); the worktree of a running session stays

  rattorney land [--base <branch>] [--remote <name>] [--request <id>] [--session <id>]
                 [--landed-ref-prefix <ref>] [--no-ff-base] [--isolated-no-hooks --expect-head <sha>]
                 [--dry-run] [--finish] [--keep-worktree] [--json]   land the branch of this checkout into its base branch

  rattorney primary realign [--apply] [--json]            move the local base branch onto the remote one
                                                            (every check is reported, nothing changes without --apply)

  rattorney reqflect <command> [options]                   the command of rattorney runs unchanged;
                                                           the rows that govern it are named on stderr
  rattorney reqflect feedback <SRQ-ID> --kind requirement|alignment|proposal

  rattorney sync [--dry-run] [--as-json]                   pull the board, replay the queued writes
  rattorney conflict list [--as-json]                       the writes the board refused
  rattorney conflict resolve --id <db/document> --keep board|client

  rattorney init [--yes] [--json]                          install rattorney on the machine
                                                          (without --yes it names what it would change)
  rattorney update [--repo <dir>] [--json]                 the configurations to the current format, the skills again
  rattorney doctor [--repo <dir>] [--json]                 one entry per check, the command that repairs each one
  rattorney uninstall [--repo <dir>] [--purge] [--json]    take rattorney off the machine
                                                          (the store and the configuration stay without --purge)
  rattorney telemetry [status|preview|enable|mute|disable|reset-id] [--json]
                                                          inspect or toggle optional anonymous daily pulse (off by default)
  rattorney feedback [--rating 1-5] [--category <cat>] [--summary <text>] [--origin human|agent_assisted] [--dry-run|--send] [--json]
                                                          preview (--dry-run default) or send redacted product feedback
  rattorney ide <mcp|tools|settings> <command> [options]   manage IDE MCP wiring, registry toggles, and permissions

Notes:
  rattorney request validation --repo <dir>  the checkout that will hold the commit. Name it when
                                              the commit is made in another checkout than the one
                                              that holds the request record - a worktree validating
                                              for the primary checkout.
`

/** Print the help of the tool. */
export function printHelp(): void {
  printResult(HELP_TEXT)
}
