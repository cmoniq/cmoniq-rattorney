/**
 * Compact root CLI help and `--all` expansion for progressive disclosure.
 *
 * Kept beside `help.ts` so the full reference text stays one single block while
 * solo local invocations see a concise overview by default.
 */

import { printResult } from "../logging/output.js"
import { HELP_TEXT, VERSION } from "./help.js"
import type { CliToken } from "./levels.js"

/** Flag that expands root help to the full command reference. */
const HELP_ALL_FLAG = "--all"

/**
 * Concise default CLI help tailored to solo local workflows.
 *
 * Server, sync, conflict, fleet, and recovery commands remain free and
 * functional behind `rattorney --help --all`, and every `<group> --help`
 * prints its full group usage unchanged.
 */
export const COMPACT_HELP_TEXT = `rattorney ${VERSION} — request-contract-attorney CLI

Usage: rattorney <command> [options]        (rattorney <command> --help prints command flags)

  rattorney request reading|clarify|validation|status|open|session|thread|close  request contracts
  rattorney task create|list|ready|show|claim|update|note|verify|close           tasks and verification
  rattorney task handoff|release|renew|snooze|history|export                     handoffs, leases, and history
  rattorney incident open|list|show|update                                       project incidents
  rattorney memory add|list|show|search|import|export                            persistent memories
  rattorney commit show|approve|attest|check-ledger                              commit approval and ledger
  rattorney land [--dry-run] [--finish]                                          land branch onto base
  rattorney worktree bootstrap|create|session|list|clean                         session worktrees
  rattorney hook install                                                         install git hooks
  rattorney config show|set|feature                                              configuration and features
  rattorney charter init|show|render                                             charter rules
  rattorney skills sync|check|render                                             IDE skills
  rattorney store init|health                                                    local store status
  rattorney mcp [--repo <dir>] [--session <id>]                                  JSON-RPC 2.0 stdio MCP server
  rattorney ui [--no-open]                                                       local task overview web UI
  rattorney init|update|doctor|uninstall                                         install and maintain rattorney
  rattorney telemetry|feedback|ide|reqflect                                      telemetry, feedback, IDE wiring, reqflect

More: rattorney --help --all   full command list (server, sync, conflict, fleet, and recovery commands)
`

/** Print full root help when `--all` is present, otherwise the compact solo overview. */
export function printRootHelp(tokens: readonly CliToken[]): void {
  const showAll = tokens.some((token) => token.kind === "flag" && token.text === HELP_ALL_FLAG)
  printResult(showAll ? HELP_TEXT : COMPACT_HELP_TEXT)
}
