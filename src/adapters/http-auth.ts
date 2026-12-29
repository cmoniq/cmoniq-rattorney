import { createHash, timingSafeEqual } from "node:crypto"
import type { WorkTokenBinding, WorkTokenRegistry } from "./work-token-registry.js"

/**
 * Constant-time HTTP token authentication and scope resolution for the remote HTTP service
 * (`SRQ-RAT-003`, `SRQ-RAT-199`).
 *
 * Every configured static token and run-issued `work` token is compared via SHA-256 +
 * `timingSafeEqual` without short-circuiting so response timing reveals neither token
 * length nor which scope matched.
 */

/** What a caller may do on the remote HTTP service. */
export type HttpAccess =
  | "none"
  | "read"
  | "supervise-read"
  | "supervise"
  | "decide"
  | "work"
  | "full"

/** Configured static bearer tokens on the HTTP service. */
export interface HttpTokenConfig {
  readonly token: string
  readonly readToken?: string
  readonly superviseReadToken?: string
  readonly superviseToken?: string
  readonly decideToken?: string
}

/** Resolved caller identity from the Authorization header. */
export interface HttpCaller {
  readonly access: HttpAccess
  readonly workBinding?: WorkTokenBinding
}

/**
 * Whether the Authorization header carries `token` in constant time.
 *
 * Both sides are hashed before `timingSafeEqual` so differing lengths never leak.
 */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header) return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  const given = createHash("sha256").update(match[1].trim()).digest()
  const expected = createHash("sha256").update(token).digest()
  return timingSafeEqual(given, expected)
}

/** Refuse duplicate non-empty tokens across distinct access scopes at startup. */
export function validateDistinctHttpTokens(tokens: HttpTokenConfig): void {
  const seen: Array<{ readonly role: string; readonly value: string }> = [
    { role: "full", value: tokens.token },
    ...(tokens.readToken ? [{ role: "read", value: tokens.readToken }] : []),
    ...(tokens.superviseReadToken ? [{ role: "supervise-read", value: tokens.superviseReadToken }] : []),
    ...(tokens.superviseToken ? [{ role: "supervise", value: tokens.superviseToken }] : []),
    ...(tokens.decideToken ? [{ role: "decide", value: tokens.decideToken }] : []),
  ]
  for (let i = 0; i < seen.length; i += 1) {
    for (let j = i + 1; j < seen.length; j += 1) {
      const a = createHash("sha256").update(seen[i].value).digest()
      const b = createHash("sha256").update(seen[j].value).digest()
      if (timingSafeEqual(a, b)) {
        throw new Error(
          `Configured HTTP tokens for scopes "${seen[i].role}" and "${seen[j].role}" must be distinct.`,
        )
      }
    }
  }
}

/**
 * Resolve the caller's access scope and optional `work` token binding in constant time
 * across all configured static tokens and active run-issued `work` tokens.
 */
export function resolveHttpCaller(
  header: string | undefined,
  tokens: HttpTokenConfig,
  workTokens?: WorkTokenRegistry,
): HttpCaller {
  if (!header) return { access: "none" }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return { access: "none" }
  const rawToken = match[1].trim()
  if (!rawToken) return { access: "none" }
  const given = createHash("sha256").update(rawToken).digest()

  let matched: HttpAccess = "none"
  const check = (candidate: string | undefined, scope: HttpAccess) => {
    if (!candidate) return
    const expected = createHash("sha256").update(candidate).digest()
    if (timingSafeEqual(given, expected)) matched = scope
  }

  check(tokens.readToken, "read")
  check(tokens.superviseReadToken, "supervise-read")
  check(tokens.superviseToken, "supervise")
  check(tokens.decideToken, "decide")
  check(tokens.token, "full")

  const workBinding = workTokens?.matchHash(given)
  if (matched !== "none") return { access: matched }
  if (workBinding) return { access: "work", workBinding }
  return { access: "none" }
}

/** Resolve the caller's static access scope in constant time. */
export function resolveHttpAccess(header: string | undefined, tokens: HttpTokenConfig): HttpAccess {
  return resolveHttpCaller(header, tokens).access
}
