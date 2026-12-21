/**
 * The text that the messages of a session carry.
 *
 * The adapter needs the last prompt of the user, the last answer of the assistant and the
 * outcome of the last turn. OpenCode delivers the messages in a shape that has changed over
 * time, so every helper reads each field that can hold the text.
 */

/** The text of the parts of a message, joined by newlines. */
function extractTextParts(parts: unknown[]): string | undefined {
  const texts = parts
    .map((p) => {
      const part = p as Record<string, unknown> | undefined
      if (part?.type === "text" && typeof part.text === "string") return part.text.trim()
      return ""
    })
    .filter(Boolean)
  return texts.length > 0 ? texts.join("\n") : undefined
}

/** The text of the last answer of the assistant. */
export function extractFinalAssistantText(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined
    if (!msg) continue
    if (msg.type === "assistant" || msg.role === "assistant") {
      if (typeof msg.text === "string" && msg.text.trim()) return msg.text.trim()
      if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim()
      if (Array.isArray(msg.content)) {
        const joined = extractTextParts(msg.content)
        if (joined) return joined
      }
      if (Array.isArray(msg.parts)) {
        const joined = extractTextParts(msg.parts)
        if (joined) return joined
      }
    }
  }
  return undefined
}

/** The text of the last prompt of the user. */
export function extractLastUserPrompt(messages: unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined
    if (!msg) continue
    if (msg.type === "user" || msg.role === "user") {
      if (typeof msg.text === "string" && msg.text.trim()) return msg.text.trim()
      if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim()
      if (Array.isArray(msg.content)) {
        const joined = extractTextParts(msg.content)
        if (joined) return joined
      }
      if (Array.isArray(msg.parts)) {
        const joined = extractTextParts(msg.parts)
        if (joined) return joined
      }
    }
  }
  return undefined
}

/** The outcome of the last turn and the reason of a failed one. */
export function extractLastTurnOutcome(messages: unknown[]): { outcome?: string; reason?: string } {
  let outcome: string | undefined
  let reason: string | undefined
  for (const raw of messages) {
    const msg = raw as { type?: string; outcome?: string; error?: { message?: string } } | undefined
    if (msg?.type === "idle" && typeof msg.outcome === "string") outcome = msg.outcome
    if (msg?.type === "assistant" && !reason && typeof msg.error?.message === "string") {
      reason = msg.error.message
    }
  }
  return { outcome, reason }
}
