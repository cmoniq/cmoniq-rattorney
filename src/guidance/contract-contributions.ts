import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AbilityCatalog } from "@cmoniq/cmoniq-ide-adapter"
import type { Rizzplay } from "@cmoniq/cmoniq-rizzler"
import type { ContractStateSnapshot } from "../adapters/contract-state.js"
import {
  evaluateAccountabilityCardGuidance,
  type AccountabilityCardDecision,
} from "./accountability-card-policy.js"
import {
  evaluateOfflineModeGuidance,
  writeOfflineModeState,
  type OfflineModeDecision,
} from "./offline-mode-policy.js"
import {
  evaluatePostEditMirrorGuidance,
  readPostEditMirrorState,
  writePostEditMirrorState,
  type PostEditMirrorDecision,
} from "./post-edit-mirror-policy.js"
import {
  evaluateRequestReadingGuidance,
  type RequestReadingDecision,
} from "./request-reading-policy.js"

/**
 * Rattorney contract contribution envelope builder (`t-cb3a7c`).
 *
 * Bridges rattorney's owner-defined `request-reading` and `accountability-card` policies to the
 * generic `POST /state` `contribute` contract (`contributionContract: 1`). Keeps dynamic facts
 * strictly separate from compiled `rizzplay/rattorney.json` templates and generates monotonic
 * cross-process revisions so hooks, MCP tools, and CLI commands never collide on `stale-revision`.
 */

/** Contribution contract version targeted by rattorney's contribution publisher. */
export const RATTORNEY_CONTRIBUTION_CONTRACT_VERSION = 1

/** Canonical owner name for rattorney contributions. */
export const RATTORNEY_CONTRIBUTION_OWNER = "rattorney"

/** Local contribution IDs owned by rattorney. */
export const REQUEST_READING_CONTRIBUTION_ID = "request-reading"
export const ACCOUNTABILITY_CARD_CONTRIBUTION_ID = "accountability-card"
export const POST_EDIT_MIRROR_CONTRIBUTION_ID = "post-edit-mirror"
export const OFFLINE_MODE_CONTRIBUTION_ID = "offline-mode"
export const DEFERRED_WAKEUP_CONTRIBUTION_ID = "deferred-wakeup"

/** Canonical ref `<owner>/<id>` constants for rattorney contributions. */
export const REQUEST_READING_CONTRIBUTION_REF = `${RATTORNEY_CONTRIBUTION_OWNER}/${REQUEST_READING_CONTRIBUTION_ID}`
export const ACCOUNTABILITY_CARD_CONTRIBUTION_REF = `${RATTORNEY_CONTRIBUTION_OWNER}/${ACCOUNTABILITY_CARD_CONTRIBUTION_ID}`
export const POST_EDIT_MIRROR_CONTRIBUTION_REF = `${RATTORNEY_CONTRIBUTION_OWNER}/${POST_EDIT_MIRROR_CONTRIBUTION_ID}`
export const OFFLINE_MODE_CONTRIBUTION_REF = `${RATTORNEY_CONTRIBUTION_OWNER}/${OFFLINE_MODE_CONTRIBUTION_ID}`
export const DEFERRED_WAKEUP_CONTRIBUTION_REF = `${RATTORNEY_CONTRIBUTION_OWNER}/${DEFERRED_WAKEUP_CONTRIBUTION_ID}`

const MAX_PACKAGE_SEARCH_DEPTH = 6

/** Compiled content reference (`ref` + deterministic `sha256` digest) for one contribution. */
export interface RattorneyContributionContentRef {
  readonly ref: string
  readonly digest: string
}

/** Compiled content refs loaded from bundled `rizzplay/rattorney.json`. */
export interface RattorneyContractContentRefs {
  readonly requestReading?: RattorneyContributionContentRef
  readonly accountabilityCard?: RattorneyContributionContentRef
  readonly postEditMirror?: RattorneyContributionContentRef
  readonly offlineMode?: RattorneyContributionContentRef
  readonly deferredWakeup?: RattorneyContributionContentRef
}

/** Wire payload for one session-scoped `POST /state` `contribute` request. */
export interface RattorneyContributionRequest {
  readonly program: string
  readonly session: string
  readonly contribute:
    | {
        readonly owner: typeof RATTORNEY_CONTRIBUTION_OWNER
        readonly id: string
        readonly revision: number
        readonly contract: typeof RATTORNEY_CONTRIBUTION_CONTRACT_VERSION
        readonly content: RattorneyContributionContentRef
        readonly facts: Readonly<Record<string, string | number | boolean | readonly (string | number | boolean)[]>>
        readonly observedAt: string
        readonly match?: { readonly projects?: readonly string[] }
      }
    | {
        readonly owner: typeof RATTORNEY_CONTRIBUTION_OWNER
        readonly id: string
        readonly revision: number
        readonly contract: typeof RATTORNEY_CONTRIBUTION_CONTRACT_VERSION
        readonly withdraw: true
      }
}

/** Options controlling contract contribution envelope construction. */
export interface BuildContractContributionsOptions {
  readonly program: string
  readonly session: string
  readonly snapshot: ContractStateSnapshot
  readonly features?: { readonly requests?: boolean }
  readonly env?: NodeJS.ProcessEnv
  readonly catalog?: AbilityCatalog
  readonly contentRefs?: RattorneyContractContentRefs
  readonly nowMs?: number
  readonly revision?: number
  /** Current turn key (for example the governing message record id) for same-turn mirror compaction. */
  readonly turnKey?: string
  /** Latest confirmed `deliveredRevision` for `rattorney/post-edit-mirror`, if checked from rizzstructions. */
  readonly postEditMirrorDeliveredRevision?: number
  /** Optional explicit directory for per-session post-edit-mirror persistence (tests). */
  readonly mirrorStateDir?: string
}

/** Whether `(program, session)` has an unconfirmed post-edit-mirror batch that benefits from checking `deliveredRevision`. */
export function needsPostEditMirrorStatusCheck(
  program: string,
  session: string,
  env?: NodeJS.ProcessEnv,
  stateDir?: string,
): boolean {
  const state = readPostEditMirrorState(program, session, env, stateDir)
  return state.lastPublishedRevision !== undefined && state.inFlightPaths.length > 0
}

let cachedBundledRefs: RattorneyContractContentRefs | undefined
let lastAllocatedRevision = 0

/** Allocate a strictly monotonic positive integer revision safe across short-lived CLI/MCP/hook processes. */
export function nextContributionRevision(nowMs: number = Date.now()): number {
  const candidate = Math.max(1, Math.floor(nowMs))
  lastAllocatedRevision = candidate > lastAllocatedRevision ? candidate : lastAllocatedRevision + 1
  return lastAllocatedRevision
}

/** Locate the bundled `rizzplay/rattorney.json` file packaged with `@cmoniq/cmoniq-rattorney`. */
export function bundledRattorneyRizzplayPath(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < MAX_PACKAGE_SEARCH_DEPTH; depth += 1) {
    const candidate = join(dir, "rizzplay", "rattorney.json")
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** Load compiled `request-reading` and `accountability-card` content refs from `rizzplay/rattorney.json`. */
export function loadBundledContractContributionRefs(
  rizzplayFile: string | undefined = bundledRattorneyRizzplayPath(),
): RattorneyContractContentRefs {
  if (rizzplayFile === undefined) return {}
  const useCache = rizzplayFile === bundledRattorneyRizzplayPath()
  if (useCache && cachedBundledRefs !== undefined) return cachedBundledRefs
  try {
    const parsed = JSON.parse(readFileSync(rizzplayFile, "utf8")) as Partial<Rizzplay>
    const list = parsed.contributions ?? []
    const reading = list.find((entry) => entry.ref === REQUEST_READING_CONTRIBUTION_REF)
    const card = list.find((entry) => entry.ref === ACCOUNTABILITY_CARD_CONTRIBUTION_REF)
    const mirror = list.find((entry) => entry.ref === POST_EDIT_MIRROR_CONTRIBUTION_REF)
    const offline = list.find((entry) => entry.ref === OFFLINE_MODE_CONTRIBUTION_REF)
    const wakeup = list.find((entry) => entry.ref === DEFERRED_WAKEUP_CONTRIBUTION_REF)
    const refs: RattorneyContractContentRefs = {
      ...(reading ? { requestReading: { ref: reading.ref, digest: reading.digest } } : {}),
      ...(card ? { accountabilityCard: { ref: card.ref, digest: card.digest } } : {}),
      ...(mirror ? { postEditMirror: { ref: mirror.ref, digest: mirror.digest } } : {}),
      ...(offline ? { offlineMode: { ref: offline.ref, digest: offline.digest } } : {}),
      ...(wakeup ? { deferredWakeup: { ref: wakeup.ref, digest: wakeup.digest } } : {}),
    }
    if (useCache) cachedBundledRefs = refs
    return refs
  } catch {
    return {}
  }
}

/** Clear cached bundled content refs (used by tests after recompiling fixtures). */
export function resetBundledContractContributionRefsCache(): void {
  cachedBundledRefs = undefined
}

function buildEnvelope(
  program: string,
  session: string,
  id: string,
  decision:
    | RequestReadingDecision
    | AccountabilityCardDecision
    | Exclude<PostEditMirrorDecision, { readonly action: "none" }>
    | Exclude<OfflineModeDecision, { readonly action: "none" }>,
  contentRef: RattorneyContributionContentRef | undefined,
  revision: number,
  observedAt: string,
): RattorneyContributionRequest | undefined {
  if (decision.action === "withdraw") {
    return {
      program,
      session,
      contribute: {
        owner: RATTORNEY_CONTRIBUTION_OWNER,
        id,
        revision,
        contract: RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
        withdraw: true,
      },
    }
  }
  if (!contentRef) return undefined
  return {
    program,
    session,
    contribute: {
      owner: RATTORNEY_CONTRIBUTION_OWNER,
      id,
      revision,
      contract: RATTORNEY_CONTRIBUTION_CONTRACT_VERSION,
      content: contentRef,
      facts: decision.facts as unknown as Readonly<
        Record<string, string | number | boolean | readonly (string | number | boolean)[]>
      >,
      observedAt,
    },
  }
}

/**
 * Build the session-scoped `request-reading` and `accountability-card` contribution requests
 * for one published contract snapshot.
 *
 * Returns an empty list when `features.requests === false` (keeping `features.tasks` independent).
 */
export function buildContractContributionRequests(
  options: BuildContractContributionsOptions,
): RattorneyContributionRequest[] {
  if (options.features?.requests === false) return []

  const nowMs = options.nowMs ?? Date.now()
  const observedAt = new Date(nowMs).toISOString()
  const refs = options.contentRefs ?? loadBundledContractContributionRefs()

  const readingDecision = evaluateRequestReadingGuidance({
    phase: options.snapshot.phase,
    isChatOnly: options.snapshot.isChatOnly,
    sessionId: options.session,
    catalog: options.catalog,
    env: options.env,
  })
  const cardDecision = evaluateAccountabilityCardGuidance({
    activeRequests: options.snapshot.activeRequests,
    requests: options.snapshot.requests,
    message: options.snapshot.message,
  })

  const readingRev = options.revision ?? nextContributionRevision(nowMs)
  const cardRev = options.revision ?? nextContributionRevision(nowMs)

  const out: RattorneyContributionRequest[] = []
  const readingReq = buildEnvelope(
    options.program,
    options.session,
    REQUEST_READING_CONTRIBUTION_ID,
    readingDecision,
    refs.requestReading,
    readingRev,
    observedAt,
  )
  if (readingReq) out.push(readingReq)

  const cardReq = buildEnvelope(
    options.program,
    options.session,
    ACCOUNTABILITY_CARD_CONTRIBUTION_ID,
    cardDecision,
    refs.accountabilityCard,
    cardRev,
    observedAt,
  )
  if (cardReq) out.push(cardReq)

  const mirrorDecision = evaluatePostEditMirrorGuidance({
    program: options.program,
    session: options.session,
    paths: options.snapshot.paths,
    isChatOnly: options.snapshot.isChatOnly,
    activeRequests: options.snapshot.activeRequests,
    requests: options.snapshot.requests,
    turnKey: options.turnKey,
    deliveredRevision: options.postEditMirrorDeliveredRevision,
    env: options.env,
    stateDir: options.mirrorStateDir,
  })
  if (mirrorDecision.action === "publish" || mirrorDecision.action === "withdraw") {
    const mirrorRev = options.revision ?? nextContributionRevision(nowMs)
    const mirrorReq = buildEnvelope(
      options.program,
      options.session,
      POST_EDIT_MIRROR_CONTRIBUTION_ID,
      mirrorDecision,
      refs.postEditMirror,
      mirrorRev,
      observedAt,
    )
    if (mirrorReq) {
      out.push(mirrorReq)
      writePostEditMirrorState(
        options.program,
        options.session,
        { ...mirrorDecision.nextState, lastPublishedRevision: mirrorRev },
        options.env,
        options.mirrorStateDir,
      )
    } else {
      writePostEditMirrorState(
        options.program,
        options.session,
        mirrorDecision.nextState,
        options.env,
        options.mirrorStateDir,
      )
    }
  } else {
    writePostEditMirrorState(
      options.program,
      options.session,
      mirrorDecision.nextState,
      options.env,
      options.mirrorStateDir,
    )
  }

  return out
}

/** Options controlling board-outage `offline-mode` contribution construction (independent of request/task toggles). */
export interface BuildOfflineModeContributionOptions {
  readonly program: string
  readonly session: string
  readonly offline: boolean
  readonly offlineSince?: string
  readonly deliveredRevision?: number
  readonly contentRefs?: RattorneyContractContentRefs
  readonly env?: NodeJS.ProcessEnv
  readonly stateDir?: string
  readonly nowMs?: number
  readonly minOutageMs?: number
  readonly revision?: number
}

/** Build the session-scoped `rattorney/offline-mode` contribution request when state changes, or `undefined` when silent. */
export function buildOfflineModeContributionRequest(
  options: BuildOfflineModeContributionOptions,
): RattorneyContributionRequest | undefined {
  const nowMs = options.nowMs ?? Date.now()
  const refs = options.contentRefs ?? loadBundledContractContributionRefs()
  const decision = evaluateOfflineModeGuidance({
    program: options.program,
    session: options.session,
    offline: options.offline,
    offlineSince: options.offlineSince,
    deliveredRevision: options.deliveredRevision,
    env: options.env,
    stateDir: options.stateDir,
    nowMs,
    minOutageMs: options.minOutageMs,
  })
  if (decision.action === "none") {
    writeOfflineModeState(options.program, options.session, decision.nextState, options.env, options.stateDir)
    return undefined
  }
  const rev = options.revision ?? nextContributionRevision(nowMs)
  const req = buildEnvelope(
    options.program,
    options.session,
    OFFLINE_MODE_CONTRIBUTION_ID,
    decision,
    refs.offlineMode,
    rev,
    new Date(nowMs).toISOString(),
  )
  writeOfflineModeState(
    options.program,
    options.session,
    req && decision.action === "publish" ? { ...decision.nextState, lastPublishedRevision: rev } : decision.nextState,
    options.env,
    options.stateDir,
  )
  return req
}
