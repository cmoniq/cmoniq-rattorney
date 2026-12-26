import type { PromptEvent, ToolBeforeEvent } from "@cmoniq/cmoniq-ide-adapter"
import type { RequestContractEngine } from "../core/engine.js"

/**
 * The command the user ran in the prompt of the agentic IDE, when no message holds it yet.
 *
 * The agentic IDE calls no hook for such a command, so it arrives with the tool calls of the
 * agent that follow it. Every one of them carries it: the id of the prompt says whether a
 * message holds the command already (SRQ-RAT-176).
 */
export async function unrecordedShellCommand(
  engine: RequestContractEngine,
  event: ToolBeforeEvent,
): Promise<PromptEvent | undefined> {
  const command = event.shellCommandPrompt
  if (!command?.promptId) return undefined
  const records = await engine.viewSession(event.sessionId)
  return records.some((record) => record.fields?.promptId === command.promptId) ? undefined : command
}
