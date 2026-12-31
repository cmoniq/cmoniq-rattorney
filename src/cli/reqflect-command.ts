import { spawnSyncCommand } from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"
import { causeOf, reportNote, reportRefusal } from "../logging/output.js"
import {
  usageRefusal,
  failedRefusal,
  missingFlagRefusal,
  noteMessage,
} from "../logging/refusal-message.js"
import { REQFLECT_NOTED, REQFLECT_REFUSED } from "../logging/events.js"
import { srqsForCliCommand } from "../reqflect-map.js"
import { reqflectInvocation, resolveReqflectBinary } from "../reqflect-runtime.js"

/**
 * The command of reqflect in the command line of rattorney.
 *
 * `rattorney reqflect <command>` runs the command of rattorney unchanged and names the
 * rows that govern it on the error output. The stdout stays the output of the command,
 * so a pipe that reads the list of the tasks reads the list of the tasks
 * (SRQ-RFL-004).
 *
 * The feedback is the one command that rattorney does not run: it belongs to reqflect,
 * because reqflect is the one that hands a review and a proposal over to the service of
 * Reqcoon (SRQ-RFL-007, SRQ-RFL-011).
 */

export interface ReqflectCommandOptions {
  /** The command of rattorney that runs the inner command. */
  readonly runCommand: (args: string[]) => Promise<number>
}

/** Run the command of reqflect in the command line of rattorney. */
export async function runReqflectCommand(
  rest: readonly string[],
  options: ReqflectCommandOptions,
): Promise<number> {
  const [subcommand, ...args] = rest
  if (!subcommand) {
    reportRefusal(
      usageRefusal("reqflect", "rattorney reqflect <command> [options]"),
      REQFLECT_REFUSED,
    )
    return 2
  }

  if (subcommand === "feedback") {
    return delegateFeedback(args)
  }

  // The key of the map carries the group and the subcommand: `task list` and
  // `conflict list` are two words, `sync` is one.
  const key = args.length > 0 ? `${subcommand} ${args[0]}` : subcommand
  const srqs = srqsForCliCommand(key)
  if (srqs.length > 0) {
    reportNote(
      noteMessage(
        `Governing requirements: ${srqs.join(", ")}`,
        "Review them with: rattorney reqflect feedback <SRQ-ID> --kind requirement|alignment|proposal",
      ),
      REQFLECT_NOTED,
    )
  } else {
    reportNote(noteMessage(`No requirement of rattorney governs \`${key}\`.`), REQFLECT_NOTED)
  }
  return await options.runCommand([...rest])
}

/**
 * Hand the feedback over to reqflect.
 *
 * A rattorney without reqflect says that it cannot record the feedback and stops with a
 * failure — it never writes a review of its own (SRQ-RFL-003).
 */
function delegateFeedback(args: readonly string[]): number {
  const binary = resolveReqflectBinary()
  if (!binary) {
    reportRefusal(
      missingFlagRefusal("reqflect feedback", "the reqflect tool", "reqflect is not installed: the feedback cannot be recorded here.", "  Install reqflect, or record the review in the service of Reqcoon."),
      REQFLECT_REFUSED,
    )
    return 1
  }
  // The root travels with the command: the sink of reqflect writes into the workspace
  // of the caller, and the caller may have named it already.
  const withRoot = args.includes("--root") ? [...args] : [...args, "--root", process.cwd()]
  const invocation = reqflectInvocation(binary, ["feedback", ...withRoot])
  let result
  try {
    connectTo("reqflect", "cli")
    result = spawnSyncCommand(invocation.command, invocation.args, { stdio: "inherit" })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reportRefusal(failedRefusal("starting reqflect", message), REQFLECT_REFUSED, causeOf(error))
    return 1
  }
  if (result.error) {
    reportRefusal(failedRefusal("starting reqflect", result.error.message), REQFLECT_REFUSED, causeOf(result.error))
    return 1
  }
  return result.status ?? 1
}
