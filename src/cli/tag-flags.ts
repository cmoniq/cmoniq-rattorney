import { refusalMessage } from "../logging/refusal-message.js"
import { boolFlag } from "./args.js"

/**
 * Shared CLI tag-flag readers for tasks, incidents, and memories.
 *
 * Supports comma-separated lists (`--tags a,b`), repeated flags (`--add-tag a --add-tag b`),
 * and explicit clearing (`--clear-tags`). Empty entries are preserved on write paths so
 * `normalizeTagsInput` refuses them loudly with `TAG_RULE` instead of silently dropping them.
 */

export type CreateTagsFlagResult =
  | { readonly ok: true; readonly provided: false }
  | { readonly ok: true; readonly provided: true; readonly tags: string[] }
  | { readonly ok: false; readonly error: string }

export type UpdateTagFlagsResult =
  | { readonly ok: true; readonly provided: false }
  | {
      readonly ok: true
      readonly provided: true
      readonly tags?: string[]
      readonly addTags?: string[]
      readonly removeTags?: string[]
    }
  | { readonly ok: false; readonly error: string }

function splitRawTagEntries(values: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of values) {
    for (const part of raw.split(",")) {
      out.push(part)
    }
  }
  return out
}

function readStrictWriteList(
  flags: Record<string, string | boolean>,
  multi: Record<string, string[]>,
  key: string,
  command: string,
  usageHint: string,
): { readonly ok: true; readonly values?: string[] } | { readonly ok: false; readonly error: string } {
  const flag = flags[key]
  if (flag === undefined) return { ok: true }
  if (typeof flag !== "string") {
    return {
      ok: false,
      error: refusalMessage({
        verdict: `REFUSED: rattorney ${command} needs a value for --${key}.`,
        cause: `Pass one or more tags: ${usageHint}.`,
      }),
    }
  }
  const rawValues = multi[key]?.length ? multi[key]! : [flag]
  return { ok: true, values: splitRawTagEntries(rawValues) }
}

/** Read optional `--tags <t1,t2>` for create commands (`task create`, `incident open`, `memory add`). */
export function readCreateTagsFlag(
  flags: Record<string, string | boolean>,
  multi: Record<string, string[]>,
  command: string,
): CreateTagsFlagResult {
  const parsed = readStrictWriteList(flags, multi, "tags", command, "--tags <tag1,tag2>")
  if (!parsed.ok) return parsed
  if (parsed.values === undefined) return { ok: true, provided: false }
  return { ok: true, provided: true, tags: parsed.values }
}

/** Read optional tag mutation flags (`--tags`, `--clear-tags`, `--add-tag`, `--remove-tag`). */
export function readUpdateTagFlags(
  flags: Record<string, string | boolean>,
  multi: Record<string, string[]>,
  command: string,
): UpdateTagFlagsResult {
  const clearTags = boolFlag(flags, "clear-tags")
  const hasReplaceFlag = flags.tags !== undefined
  const hasAddFlag = flags["add-tag"] !== undefined
  const hasRemoveFlag = flags["remove-tag"] !== undefined

  if (hasReplaceFlag && clearTags) {
    return {
      ok: false,
      error: refusalMessage({
        verdict: `REFUSED: rattorney ${command} needs one way to replace tags.`,
        cause: "--tags <t1,t2> replaces the tag list; --clear-tags empties it.",
      }),
    }
  }
  if ((hasReplaceFlag || clearTags) && (hasAddFlag || hasRemoveFlag)) {
    return {
      ok: false,
      error: refusalMessage({
        verdict: `REFUSED: rattorney ${command} cannot combine full tag replacement with incremental tag edits.`,
        cause: "Use either --tags / --clear-tags OR --add-tag / --remove-tag, not both.",
      }),
    }
  }

  if (clearTags) return { ok: true, provided: true, tags: [] }

  const tags = readStrictWriteList(flags, multi, "tags", command, "--tags <tag1,tag2>")
  if (!tags.ok) return tags
  const addTags = readStrictWriteList(flags, multi, "add-tag", command, "--add-tag <tag1,tag2>")
  if (!addTags.ok) return addTags
  const removeTags = readStrictWriteList(flags, multi, "remove-tag", command, "--remove-tag <tag1,tag2>")
  if (!removeTags.ok) return removeTags

  if (tags.values === undefined && addTags.values === undefined && removeTags.values === undefined) {
    return { ok: true, provided: false }
  }
  return {
    ok: true,
    provided: true,
    ...(tags.values !== undefined ? { tags: tags.values } : {}),
    ...(addTags.values !== undefined ? { addTags: addTags.values } : {}),
    ...(removeTags.values !== undefined ? { removeTags: removeTags.values } : {}),
  }
}

/** Read optional `--tags <t1,t2>` filter values for listing/searching (AND semantics). */
export function readFilterTagsFlag(
  flags: Record<string, string | boolean>,
  multi: Record<string, string[]>,
): string[] {
  const flag = flags.tags
  if (typeof flag !== "string") return []
  const rawValues = multi.tags?.length ? multi.tags : [flag]
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of splitRawTagEntries(rawValues)) {
    const trimmed = part.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}
