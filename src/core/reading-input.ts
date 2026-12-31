import { parseBlockedPaths } from "./blocked-paths.js"
import type { Ambiguity, MoodEntry } from "./model.js"

/**
 * The fields of a reading, read defensively.
 *
 * The transport between a tool-calling model and the plugin does not always deliver a
 * field as the schema says. These helpers turn what arrived into what the engine can
 * store, and they say what was wrong when they cannot.
 */

const ALLOWED_MOOD_KEYS: ReadonlySet<string> = new Set(["target", "sentiment"])
const ALLOWED_AMBIGUITY_KEYS: ReadonlySet<string> = new Set(["text", "verdict", "blockedPaths"])

/**
 * The mood entries of a reading, and the entries that are no mood entries.
 *
 * A mood entry is an object with a target and a sentiment: everything else is named, so
 * that the agent knows what to correct.
 */
export function parseMood(raw: unknown): { valid: MoodEntry[]; invalid: string[] } {
  if (raw === undefined || raw === null) return { valid: [], invalid: [] }
  if (!Array.isArray(raw)) return { valid: [], invalid: [String(raw)] }
  const valid: MoodEntry[] = []
  const invalid: string[] = []
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      Object.keys(item).every((key) => ALLOWED_MOOD_KEYS.has(key)) &&
      typeof (item as Record<string, unknown>).target === "string" &&
      typeof (item as Record<string, unknown>).sentiment === "string" &&
      (item as Record<string, string>).sentiment.trim().length > 0
    ) {
      valid.push({
        target: (item as Record<string, string>).target.trim(),
        sentiment: (item as Record<string, string>).sentiment.trim(),
      })
    } else {
      invalid.push(typeof item === "string" ? item : JSON.stringify(item))
    }
  }
  return { valid, invalid }
}

/**
 * The ambiguity of a request, and the reason why it cannot be read.
 *
 * The verdict decides whether the work waits for an answer: "blocking" holds it back,
 * "unimportant" lets it go.
 */
export function validateAmbiguity(raw: unknown): { ambiguity?: Ambiguity; error?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: 'Ambiguity must be an object {"text": "...", "verdict": "blocking" | "unimportant"}.' }
  }
  const obj = raw as Record<string, unknown>
  const unknownKeys = Object.keys(obj).filter((key) => obj[key] !== undefined && !ALLOWED_AMBIGUITY_KEYS.has(key))
  if (unknownKeys.length > 0) {
    return {
      error: `Ambiguity object has unrecognized key(s): ${unknownKeys.join(", ")}. Allowed keys: text, verdict, blockedPaths.`,
    }
  }
  const text = typeof obj.text === "string" ? obj.text.trim() : ""
  const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().toLowerCase() : ""
  if (!text) return { error: 'Ambiguity object requires non-empty "text".' }
  if (verdict !== "blocking" && verdict !== "unimportant") {
    return { error: 'Ambiguity object requires "verdict" of "blocking" or "unimportant".' }
  }
  if (obj.blockedPaths !== undefined) {
    if (verdict !== "blocking") {
      return {
        error: 'Ambiguity "blockedPaths" is only allowed when verdict is "blocking".',
      }
    }
    const parsedPaths = parseBlockedPaths(obj.blockedPaths, "ambiguity.blockedPaths")
    if (!parsedPaths.ok) {
      return { error: parsedPaths.message }
    }
    return {
      ambiguity: {
        text,
        verdict,
        ...(parsedPaths.paths ? { blockedPaths: parsedPaths.paths } : {}),
      },
    }
  }
  return { ambiguity: { text, verdict } }
}
