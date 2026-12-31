/**
 * The read budget as a tool of the agentic IDE adapter interface.
 *
 * Default charters ship `limit: 0` (no budget). When the active charter configures a positive
 * limit, the budget counts reads while the rattorney reading is missing, attaches a warning on
 * `tool.after`, records confirmed warning delivery via `onHandoff`, and refuses reads past the
 * limit only after at least one warning reached a confirmed host boundary (SRQ-RAT-140).
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { xdgStateHome } from "@cmoniq/cmoniq-config"
import {
  isShellTool,
  shellCommandOf,
  type Action,
  type Event,
  type Tool,
  type ToolHandoffOutcome,
} from "@cmoniq/cmoniq-ide-adapter"
import { evidenceState } from "../core/model.js"
import { STATE_READING } from "../core/states.js"
import {
  CONTEXT_TOOLS,
  FILE_READ_TOOLS,
  UI_STATE_TOOLS,
  commandChangesSomething,
  isRattorneySelfCommand,
  toolChangesSomething,
} from "../core/write-detect.js"
import { hasFurtherCommand, recordsReading, splitRequestChain } from "../core/request-chain.js"
import { RequestContractEngine } from "../core/engine.js"
import { CONTAINER_TOOLS, FOCUS_TOOLS, MEMORY_TOOLS, REQUEST_TOOLS, bareAttorneyToolName } from "./opencode-tool-names.js"
import { readBudgetRefusal, readBudgetWarning, readLimitOf } from "./read-budget.js"
import { loadCharter } from "../charter/manager.js"
import { loadFeatures } from "../charter/config.js"
import { DEFAULT_FEATURES } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { requirementProjectsFor } from "../core/requirement-projects.js"
import { createRequirementLookup } from "./requirement-lookup.js"
import { detectRequirementSearch } from "../core/requirement-search.js"
import { WorkEngine } from "../core/work-engine.js"
import { recordHookGateEvent } from "../logging/gate-telemetry.js"
import { resolveDefaultStore } from "../store/default-store.js"

/** What the budget needs from the caller. */
export interface ReadBudgetToolDeps {
  /** The contract engine: it holds the record of the message of a session. */
  engine: RequestContractEngine
  /** The number of reads the charter allows; zero means no budget. */
  limit: number
  /**
   * Optional directory for persisting per-session counters across short-lived hook subprocesses
   * (Antigravity, Claude Code). Omit for in-memory tracking inside long-lived hosts (OpenCode).
   */
  stateDir?: string
  /** Optional environment override for telemetry mode detection (tests). */
  env?: NodeJS.ProcessEnv
  /** Write a line to the log of the tool. */
  log?: (line: string) => void
}

interface SessionBudgetState {
  recordId: string
  used: number
  pending?: string
  /** True once at least one warning `attach` reached a confirmed host boundary for `recordId`. */
  notified?: boolean
}

/** Default directory where subprocess hooks persist per-session read-budget counts. */
export function defaultReadBudgetStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.RATTORNEY_READ_BUDGET_DIR?.trim()
  if (explicit) return explicit
  return join(xdgStateHome(env), "rattorney", "read-budget")
}

const LAZY_CONTRACT_MCP_SCHEMA_PATH =
  /(?:^|[\\/])\.gemini[\\/][^\\/]+[\\/]mcp[\\/](?:rattorney|reqcoon)[\\/][^\\/]+\.(?:json|md)$/i

/** Whether a file-read input targets Antigravity's lazy MCP schema directory for rattorney or reqcoon. */
function isContractMcpSchemaPath(input: Record<string, unknown>): boolean {
  for (const key of ["path", "filePath", "file_path", "Path", "TargetFile"]) {
    const val = input[key]
    if (typeof val !== "string") continue
    const trimmed = val.trim()
    if (!trimmed || trimmed.includes("..")) continue
    if (LAZY_CONTRACT_MCP_SCHEMA_PATH.test(trimmed)) return true
  }
  return false
}

/** A call that changes nothing is a read, except rattorney's own contract/schema/CLI calls and the requirement search. */
function isRead(event: Extract<Event, { kind: "tool.before" }>): boolean {
  const tool = event.tool ?? ""
  const normalized = tool.trim().toLowerCase()
  const input: Record<string, unknown> = {
    ...(event.input ?? {}),
    ...(event.path ? { path: event.path } : {}),
    ...(event.command ? { command: event.command } : {}),
  }
  const bare = bareAttorneyToolName(tool)
  if (REQUEST_TOOLS.has(bare) || CONTAINER_TOOLS.has(bare) || MEMORY_TOOLS.has(bare) || FOCUS_TOOLS.has(bare)) return false
  if (CONTEXT_TOOLS.has(normalized) || UI_STATE_TOOLS.has(normalized) || normalized === "toolsearch") return false
  // The requirement search belongs to the reading the budget asks for: charging it against the
  // budget would lock the agent out of the reading (the deadlock of 2026-12-14, SRQ-RAT-140).
  if (detectRequirementSearch(tool, input)) return false
  if (isShellTool(tool)) {
    const cmd = shellCommandOf(input)
    if (cmd && isRattorneySelfCommand(cmd)) return false
    // The request command reads nothing; the commands after it are judged after it, and
    // after a reading no read is charged (SRQ-RAT-179).
    const chain = splitRequestChain(cmd)
    if (chain) return !recordsReading(chain) && hasFurtherCommand(chain) && !commandChangesSomething(chain.rest)
  }
  if (FILE_READ_TOOLS.has(normalized) && isContractMcpSchemaPath(input)) return false
  return !toolChangesSomething(tool, input)
}

function stateFilePath(stateDir: string, ide: string, sessionId: string): string {
  const digest = createHash("sha1").update(`${ide}:${sessionId}`).digest("hex").slice(0, 20)
  return join(stateDir, `${digest}.json`)
}

function createStateAccessor(stateDir?: string) {
  const memory = new Map<string, SessionBudgetState>()
  const keyOf = (ide: string, sessionId: string) => `${ide}:${sessionId}`

  const read = (ide: string, sessionId: string): SessionBudgetState | undefined => {
    const key = keyOf(ide, sessionId)
    if (!stateDir) return memory.get(key)
    const file = stateFilePath(stateDir, ide, sessionId)
    if (!existsSync(file)) return memory.get(key)
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SessionBudgetState>
      if (typeof parsed.recordId === "string" && typeof parsed.used === "number") {
        const entry: SessionBudgetState = {
          recordId: parsed.recordId,
          used: parsed.used,
          ...(typeof parsed.pending === "string" ? { pending: parsed.pending } : {}),
          ...(parsed.notified === true ? { notified: true } : {}),
        }
        memory.set(key, entry)
        return entry
      }
    } catch {
      // Corrupt or unreadable state file: start fresh (fail open).
    }
    return undefined
  }

  const write = (ide: string, sessionId: string, state: SessionBudgetState): void => {
    memory.set(keyOf(ide, sessionId), state)
    if (!stateDir) return
    try {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(stateFilePath(stateDir, ide, sessionId), JSON.stringify(state), "utf8")
    } catch {
      // Unwritable state directory: keep in-memory state and fail open.
    }
  }

  const clear = (ide: string, sessionId: string): void => {
    memory.delete(keyOf(ide, sessionId))
    if (!stateDir) return
    try {
      rmSync(stateFilePath(stateDir, ide, sessionId), { force: true })
    } catch {
      // Best-effort cleanup.
    }
  }

  return { read, write, clear }
}

/**
 * The tool that holds the read budget of every session.
 *
 * Keeps counters in memory for long-lived hosts and persists them to `stateDir` when wired for
 * subprocess-per-hook IDEs so counts and pending warnings survive between hook invocations.
 */
export function createReadBudgetTool(deps: ReadBudgetToolDeps): Tool {
  const state = createStateAccessor(deps.stateDir)

  return {
    id: "rattorney-read-budget",

    async handle(event: Event): Promise<readonly Action[]> {
      if (deps.limit <= 0) return []

      // A prompt that a program sent is on record, but it opens no budget: the reads of the
      // turn stay as they were (SRQ-RAT-140).
      if (event.kind === "prompt" && event.origin === "program") return []
      if (event.kind === "prompt" || event.kind === "session.end") {
        // A new message opens a fresh budget; ending a session cleans up its state file.
        state.clear(event.ide, event.sessionId)
        return []
      }

      if (event.kind === "tool.before") {
        if (!isRead(event)) return []
        let recordId: string
        try {
          const record = await deps.engine.governingRecord(event.sessionId)
          if (!record) return []
          // The reading is on record: the budget is spent and the reads are free again.
          if (evidenceState(record) !== STATE_READING) {
            state.clear(event.ide, event.sessionId)
            return []
          }
          recordId = record.id
        } catch {
          // The store cannot be reached: nothing is counted (fail open, D14).
          return []
        }
        const current = state.read(event.ide, event.sessionId)
        const sameRecord = current !== undefined && current.recordId === recordId
        const priorUsed = sameRecord ? current.used : 0
        const priorNotified = sameRecord && current.notified === true
        const spent = priorUsed + 1
        if (spent > deps.limit) {
          if (priorNotified) {
            state.write(event.ide, event.sessionId, { recordId, used: spent, notified: true })
            recordHookGateEvent({
              gate: "read_limit",
              outcome: "refused",
              reason: "read_limit_exceeded",
              origin: event.ide,
              workKey: recordId,
              env: deps.env,
            })
            deps.log?.(
              `rattorney: read refused session_id=${event.sessionId} record=${recordId} reads=${spent} limit=${deps.limit}`,
            )
            return [{ kind: "refuse", reason: readBudgetRefusal(deps.limit, recordId) }]
          }
          // Never refuse a read before a warning notice reached a confirmed host boundary
          // (hosts without `attach` such as Antigravity, unattachable tool results, or parallel
          // reads before `tool.after` completes — SRQ-RAT-140).
          recordHookGateEvent({
            gate: "read_limit",
            outcome: "allowed",
            reason: "no_confirmed_warning",
            origin: event.ide,
            workKey: recordId,
            env: deps.env,
          })
          state.write(event.ide, event.sessionId, {
            recordId,
            used: spent,
            pending: readBudgetWarning(deps.limit, spent, recordId),
          })
          return []
        }
        recordHookGateEvent({
          gate: "read_limit",
          outcome: "allowed",
          reason: "within_read_limit",
          origin: event.ide,
          workKey: recordId,
          env: deps.env,
        })
        state.write(event.ide, event.sessionId, {
          recordId,
          used: spent,
          pending: readBudgetWarning(deps.limit, spent, recordId),
          ...(priorNotified ? { notified: true } : {}),
        })
        return []
      }

      if (event.kind === "tool.after") {
        const current = state.read(event.ide, event.sessionId)
        if (!current?.pending) return []
        const warning = current.pending
        state.write(event.ide, event.sessionId, {
          recordId: current.recordId,
          used: current.used,
          ...(current.notified === true ? { notified: true } : {}),
        })
        return [{ kind: "attach", text: warning }]
      }

      return []
    },

    onHandoff(outcome: ToolHandoffOutcome): void {
      if (deps.limit <= 0) return
      if (outcome.event.kind !== "tool.after") return
      const delivered = outcome.actions.some(
        (entry) =>
          entry.action.kind === "attach" &&
          (entry.status === "emitted" || entry.status === "replaced"),
      )
      if (!delivered) return
      const current = state.read(outcome.ide, outcome.event.sessionId)
      if (!current || current.notified === true) return
      state.write(outcome.ide, outcome.event.sessionId, {
        ...current,
        notified: true,
      })
    },
  }
}

/**
 * The read budget as a tool, with the dependencies the machine holds.
 *
 * The plugin of an agentic IDE wires the tools by name: the tool finds the store, the engine,
 * the charter, and its subprocess state directory itself.
 */
export function createDefaultReadBudgetTool(): Tool {
  let features = DEFAULT_FEATURES
  try {
    features = loadFeatures()
  } catch {
    // Fail open when configuration cannot be read.
  }
  let limit = 0
  if (features.requests) {
    try {
      limit = readLimitOf(loadCharter())
    } catch {
      // The charter cannot be read: no budget, no refusal (fail open).
      limit = 0
    }
  }
  if (limit <= 0) {
    return {
      id: "rattorney-read-budget",
      handle: () => [],
    }
  }
  const store = resolveDefaultStore()
  const reqcoonActive = isReqcoonActive(features)
  const engine = new RequestContractEngine(
    store,
    new WorkEngine(store),
    reqcoonActive ? requirementProjectsFor(process.cwd()) : undefined,
    reqcoonActive ? createRequirementLookup({ root: process.cwd() }) : undefined,
  )
  return createReadBudgetTool({ engine, limit, stateDir: defaultReadBudgetStateDir() })
}
