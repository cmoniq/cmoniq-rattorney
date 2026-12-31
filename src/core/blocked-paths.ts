/**
 * Validation, normalization, and scope matching for `blockedPaths` on blocking ambiguities and
 * clarifying questions (`SRQ-RAT-002`, `SRQ-RAT-052`).
 *
 * When every active blocking ambiguity and open blocking question on a governing message declares
 * explicit `blockedPaths`, the write gate holds writes touching any declared path/prefix and any
 * uncertain-scope or opaque write while allowing writes whose statically resolved repo-relative
 * target paths are disjoint from every active scope. When any active blocking item omits
 * `blockedPaths`, the message-wide stop stays in force.
 */

import {
  BLOCKED_PATH_MAX_LENGTH,
  BLOCKED_PATHS_RULE,
  describeViolations,
  trimAround,
  violationOf,
  type InputViolation,
} from "./input-patterns.js"
import {
  hasAwaitingQuestions,
  verdictOfRequest,
  type MessageRecord,
  type RequestEntry,
} from "./model.js"
import { askedQuestionsOf } from "./questions.js"

/** Windows drive prefix pattern rejected in repo-relative `blockedPaths`. */
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/

/** Result of parsing and validating an optional `blockedPaths` array. */
export type ParseBlockedPathsResult =
  | { readonly ok: true; readonly paths: string[] | undefined }
  | { readonly ok: false; readonly violations: InputViolation[]; readonly message: string }

/** One active scoped blocking item (unasked blocking ambiguity or awaiting question). */
export interface ScopedBlockingEntry {
  readonly requestId: string
  readonly kind: "blocked" | "question"
  readonly text: string
  readonly blockedPaths: readonly string[]
}

/** Aggregate blocking scope across all open requests of a governing message. */
export type MessageBlockingScope =
  | { readonly kind: "none" }
  | { readonly kind: "unscoped"; readonly requestId: string; readonly state: "blocked" | "question" }
  | { readonly kind: "scoped"; readonly entries: readonly ScopedBlockingEntry[] }

/** Canonical comparison key for a repo-relative path or directory prefix (no leading `./`, no trailing `/`). */
export function normalizeBlockedPathKey(raw: string): string {
  return trimAround(raw)
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "")
}

/**
 * Validate and normalize an optional `blockedPaths` input array.
 *
 * Rejects empty arrays, non-string entries, NUL bytes, backslashes, absolute roots (`/`, `~`,
 * drive letters), `.` alone, and `..` traversal segments. Preserves entry order while collapsing
 * duplicates that normalize to the same repo-relative key.
 */
export function parseBlockedPaths(raw: unknown, field: string = BLOCKED_PATHS_RULE.field): ParseBlockedPathsResult {
  if (raw === undefined || raw === null) return { ok: true, paths: undefined }
  const violations: InputViolation[] = []
  if (!Array.isArray(raw)) {
    violations.push({
      ...violationOf(BLOCKED_PATHS_RULE, JSON.stringify(raw), "must be a non-empty array of repo-relative paths"),
      field,
    })
    return { ok: false, violations, message: describeViolations(violations) }
  }
  if (raw.length === 0) {
    violations.push({
      ...violationOf(BLOCKED_PATHS_RULE, "[]", "must contain at least one repo-relative path when provided"),
      field,
    })
    return { ok: false, violations, message: describeViolations(violations) }
  }

  const normalized: string[] = []
  const seenKeys = new Set<string>()
  for (const [index, entry] of raw.entries()) {
    const itemField = `${field}[${index}]`
    if (typeof entry !== "string") {
      violations.push({
        ...violationOf(BLOCKED_PATHS_RULE, JSON.stringify(entry), "each blocked path must be a string"),
        field: itemField,
      })
      continue
    }
    if (entry.includes("\0")) {
      violations.push({
        ...violationOf(BLOCKED_PATHS_RULE, entry, "must not contain NUL bytes"),
        field: itemField,
      })
      continue
    }
    const trimmed = trimAround(entry)
    if (trimmed.length === 0) {
      violations.push({
        ...violationOf(BLOCKED_PATHS_RULE, entry, "path is empty"),
        field: itemField,
      })
      continue
    }
    if (trimmed.length > BLOCKED_PATH_MAX_LENGTH) {
      violations.push({
        ...violationOf(BLOCKED_PATHS_RULE, trimmed, `path is ${trimmed.length} characters long`),
        field: itemField,
      })
      continue
    }
    if (trimmed.includes("\\")) {
      violations.push({
        ...violationOf(BLOCKED_PATHS_RULE, trimmed, "use forward slashes (/) instead of backslashes"),
        field: itemField,
      })
      continue
    }
    if (trimmed.startsWith("/") || trimmed.startsWith("~") || WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
      violations.push({
        ...violationOf(BLOCKED_PATHS_RULE, trimmed, "must be a repo-relative path, not an absolute or home path"),
        field: itemField,
      })
      continue
    }
    const withoutLeadingDot = trimmed.replace(/^(?:\.\/)+/, "")
    const segments = withoutLeadingDot.replace(/\/+$/, "").split("/")
    if (
      withoutLeadingDot.length === 0 ||
      withoutLeadingDot === "." ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      violations.push({
        ...violationOf(
          BLOCKED_PATHS_RULE,
          trimmed,
          "must not be '.' alone, contain empty segments, or use '..' traversal",
        ),
        field: itemField,
      })
      continue
    }
    const key = normalizeBlockedPathKey(withoutLeadingDot)
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      // Preserve a single trailing slash when the caller wrote a directory prefix, else canonical path.
      normalized.push(withoutLeadingDot.endsWith("/") ? `${key}/` : key)
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations, message: describeViolations(violations) }
  }
  return { ok: true, paths: normalized }
}

/**
 * Whether a repo-relative written path overlaps a declared `blockedPaths` entry.
 *
 * Symmetric prefix check: a write to `migrations/001.sql` overlaps `migrations/`, and a write to
 * `migrations` (for example `rm -rf migrations`) also overlaps `migrations/001.sql`, while
 * `migrations-v2/001.sql` does not overlap `migrations/`.
 */
export function pathsOverlap(candidateRepoRelPath: string, blockedPath: string): boolean {
  const candidate = normalizeBlockedPathKey(candidateRepoRelPath)
  const blocked = normalizeBlockedPathKey(blockedPath)
  if (candidate.length === 0 || blocked.length === 0) return false
  return candidate === blocked || candidate.startsWith(`${blocked}/`) || blocked.startsWith(`${candidate}/`)
}

/** Merge multiple path lists while deduplicating by canonical repo-relative key. */
export function mergeBlockedPaths(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const entry of list) {
      const key = normalizeBlockedPathKey(entry)
      if (!key || seen.has(key)) continue
      seen.add(key)
      merged.push(entry)
    }
  }
  return merged.length > 0 ? merged : undefined
}

/**
 * Return the active `blockedPaths` scope of one open request for inspection views (`list_open_requests`,
 * contract state). Returns `undefined` when the request is not blocked or has an unscoped stop.
 */
export function activeBlockedPathsOfRequest(request: RequestEntry): string[] | undefined {
  if (request.decision) return undefined
  if (hasAwaitingQuestions(request)) {
    const open = askedQuestionsOf(request).filter((entry) => !entry.resolvedAt)
    if (open.length === 0) return undefined
    const lists: Array<readonly string[]> = []
    for (const entry of open) {
      if (!entry.blockedPaths || entry.blockedPaths.length === 0) return undefined
      lists.push(entry.blockedPaths)
    }
    return mergeBlockedPaths(...lists)
  }
  if (verdictOfRequest(request) === "blocking") {
    const scoped = request.reading?.ambiguity?.blockedPaths
    return scoped && scoped.length > 0 ? mergeBlockedPaths(scoped) : undefined
  }
  return undefined
}

/**
 * Compute the aggregate blocking scope across all unconcluded requests of a governing message.
 *
 * Fail-closed: if ANY active unasked blocking ambiguity or open awaiting question omits
 * `blockedPaths`, returns `{ kind: "unscoped" }` so all writes wait until answered.
 */
export function activeBlockingScopeOf(record: Pick<MessageRecord, "requests">): MessageBlockingScope {
  const entries: ScopedBlockingEntry[] = []
  for (const request of record.requests) {
    if (request.decision) continue
    if (hasAwaitingQuestions(request)) {
      const openQuestions = askedQuestionsOf(request).filter((entry) => !entry.resolvedAt)
      if (openQuestions.length === 0) {
        return { kind: "unscoped", requestId: request.id, state: "question" }
      }
      for (const question of openQuestions) {
        if (!question.blockedPaths || question.blockedPaths.length === 0) {
          return { kind: "unscoped", requestId: request.id, state: "question" }
        }
        entries.push({
          requestId: request.id,
          kind: "question",
          text: question.question,
          blockedPaths: question.blockedPaths,
        })
      }
      continue
    }
    if (verdictOfRequest(request) === "blocking") {
      const blockedPaths = request.reading?.ambiguity?.blockedPaths
      if (!blockedPaths || blockedPaths.length === 0) {
        return { kind: "unscoped", requestId: request.id, state: "blocked" }
      }
      entries.push({
        requestId: request.id,
        kind: "blocked",
        text: request.reading?.ambiguity?.text ?? "blocking ambiguity",
        blockedPaths,
      })
    }
  }
  if (entries.length === 0) return { kind: "none" }
  return { kind: "scoped", entries }
}
