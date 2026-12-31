import { isBatchToolEnabledSafe } from "../charter/batch-tools-registry.js"
import { loadConfig } from "../charter/config.js"
import type { RattorneyMcpDeps } from "./mcp-types.js"

/** Task MCP tools whose schemas carry the optional `batch` marking property. */
const BATCH_MARKING_TOOLS: ReadonlySet<string> = new Set(["create_task", "update_task"])

/** Visibility flags for progressive disclosure of fleet and multi-host MCP schema fields. */
export interface SoloSchemaVisibility {
  /** Expose `batch` on `create_task` and `update_task`. */
  readonly showBatch: boolean
  /** Expose `host` on task listing tools and `handoff.host` on handoff-capable tools. */
  readonly showHost: boolean
}

type SchemaProperties = Record<string, unknown>
type ToolWithSchema = { readonly name: string; readonly inputSchema?: { readonly properties?: SchemaProperties } }

/**
 * Tells whether the configured rattorney store uses the local embedded SQLite backend.
 *
 * Fails open to `false` when the configuration cannot be read so remote/multi-host schema
 * fields are never stripped silently; store startup still refuses invalid configuration loudly.
 */
export function isLocalStoreBackend(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return loadConfig(env).store.backend === "local"
  } catch {
    return false
  }
}

/**
 * Resolve schema visibility for fleet (`batch`) and multi-host (`host`, `handoff.host`) fields.
 *
 * Network HTTP `/mcp` servers (`rattorney serve`) always expose the full schema because they
 * serve remote multi-machine clients even when the server process itself stores data in SQLite
 * without a local `cmoniq-tools.json`.
 */
export function resolveSoloSchemaVisibility(
  deps: Pick<RattorneyMcpDeps, "env" | "networkService"> = {},
): SoloSchemaVisibility {
  if (deps.networkService === true) {
    return { showBatch: true, showHost: true }
  }
  return {
    showBatch: isBatchToolEnabledSafe(deps.env),
    showHost: !isLocalStoreBackend(deps.env),
  }
}

function handoffPropertiesOf(props: SchemaProperties): SchemaProperties | undefined {
  const handoff = props.handoff as { properties?: SchemaProperties } | undefined
  return handoff?.properties
}

function hasHostProperty(props: SchemaProperties): boolean {
  const nested = handoffPropertiesOf(props)
  return Object.hasOwn(props, "host") || (nested !== undefined && Object.hasOwn(nested, "host"))
}

function needsSoloPruning(props: SchemaProperties, toolName: string, visibility: SoloSchemaVisibility): boolean {
  if (!visibility.showBatch && BATCH_MARKING_TOOLS.has(toolName) && Object.hasOwn(props, "batch")) {
    return true
  }
  return !visibility.showHost && hasHostProperty(props)
}

/**
 * Omit fleet (`batch`) and cross-host (`host`, `handoff.host`) properties from a tool schema
 * when not needed on a solo local install.
 *
 * Handlers still accept every omitted field on `tools/call`; only the schema advertised by
 * `tools/list` is narrowed, and tools without pruned fields are returned unchanged without cloning.
 */
export function pruneSoloSchema<T extends ToolWithSchema>(tool: T, visibility: SoloSchemaVisibility): T {
  const props = tool.inputSchema?.properties
  if (!props || !needsSoloPruning(props, tool.name, visibility)) return tool

  const cloned = structuredClone(tool) as {
    name: string
    inputSchema: { properties: SchemaProperties }
  }
  const clonedProps = cloned.inputSchema.properties
  if (!visibility.showBatch && BATCH_MARKING_TOOLS.has(tool.name)) {
    delete clonedProps.batch
  }
  if (!visibility.showHost) {
    delete clonedProps.host
    const nested = handoffPropertiesOf(clonedProps)
    if (nested) delete nested.host
  }
  return cloned as unknown as T
}
