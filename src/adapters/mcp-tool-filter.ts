import { existsSync } from "node:fs"
import { join } from "node:path"
import type { FeaturesConfig } from "../charter/features.js"
import { isReqcoonActive } from "../charter/reqcoon-registry.js"
import { listRegisteredProjects } from "../core/requirement-search.js"
import {
  focusProfilesAvailable,
  focusWorkToolAvailable,
  focusWorkToolForEnv,
  pruneReadRequestFocusSchema,
} from "./mcp-focus-work.js"
import { pruneSoloSchema, resolveSoloSchemaVisibility } from "./mcp-solo-schema.js"
import { featureForTool } from "./opencode-tool-names.js"
import { RATTORNEY_MCP_TOOLS, withClaudeDeferralMeta } from "./mcp-tools.js"
import type { RattorneyMcpDeps } from "./mcp-types.js"
import { workTokenMcpTools } from "./mcp-work-token.js"

function worktreeToolAvailable(features: FeaturesConfig, repoRoot?: string): boolean {
  if (features.worktrees) return true
  return typeof repoRoot === "string" && repoRoot.length > 0 && existsSync(join(repoRoot, ".rattorney", "worktree.json"))
}

function reqcoonPropertiesActive(
  features: FeaturesConfig,
  repoRoot?: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!isReqcoonActive(features, env)) return false
  if (typeof repoRoot !== "string" || repoRoot.length === 0) return true
  return listRegisteredProjects(repoRoot).length > 0
}

/** Filter and tailor MCP tool descriptors to active features, focus catalog, and session requirements. */
export function filterMcpTools(
  features: FeaturesConfig,
  sessionScopedTools: ReadonlySet<string>,
  deps: Pick<RattorneyMcpDeps, "requireSession" | "repoRoot" | "env" | "workClient" | "networkService"> = {},
): readonly unknown[] {
  if (deps.workClient) {
    return workTokenMcpTools(features)
  }
  const requireSession = deps.requireSession === true
  const showWorktree = worktreeToolAvailable(features, deps.repoRoot)
  const showFocusWork = focusWorkToolAvailable(deps.env)
  const showFocusProfiles = showFocusWork && focusProfilesAvailable(deps.env)
  const showReqcoon = reqcoonPropertiesActive(features, deps.repoRoot, deps.env)
  const soloVisibility = resolveSoloSchemaVisibility(deps)
  return RATTORNEY_MCP_TOOLS.filter((tool) => {
    if (tool.name === "create_session_worktree") return showWorktree
    if (tool.name === "focus_work") return showFocusWork
    const feature = featureForTool(tool.name)
    return !feature || features[feature]
  })
    .map((tool) => {
      if (tool.name === "focus_work") {
        return focusWorkToolForEnv(deps.env)
      }
      if (tool.name === "read_request") {
        if (showReqcoon && showFocusWork && showFocusProfiles && features.tasks && features.incidents) return tool
        const cloned = structuredClone(tool) as {
          name: string
          inputSchema?: {
            properties?: {
              focus?: Record<string, unknown>
              requests?: { items?: { properties?: Record<string, unknown> } }
            }
          }
        }
        if (!showFocusWork && cloned.inputSchema?.properties) delete cloned.inputSchema.properties.focus
        else if (!showFocusProfiles) pruneReadRequestFocusSchema(cloned.inputSchema?.properties?.focus, deps.env)
        const reqProps = cloned.inputSchema?.properties?.requests?.items?.properties
        if (reqProps) {
          if (!showReqcoon) {
            delete reqProps.requirements
            delete reqProps.concepts
          }
          if (!features.tasks) delete reqProps.taskId
          if (!features.incidents) delete reqProps.incidentId
        }
        return cloned
      }
      if (tool.name === "create_task" || tool.name === "update_task") {
        if (showReqcoon) return tool
        const cloned = structuredClone(tool) as {
          name: string
          inputSchema?: { properties?: Record<string, unknown> }
        }
        const props = cloned.inputSchema?.properties
        if (props && !showReqcoon) {
          delete props.requirements
        }
        return cloned
      }
      return tool
    })
    .map((tool) => pruneSoloSchema(tool, soloVisibility))
    .map((tool) => {
      const withSession =
        !requireSession || !sessionScopedTools.has(tool.name)
          ? tool
          : {
              ...tool,
              inputSchema: {
                ...(tool.inputSchema as Record<string, unknown>),
                required: [
                  ...new Set([
                    ...(Array.isArray((tool.inputSchema as Record<string, unknown>).required)
                      ? ((tool.inputSchema as Record<string, unknown>).required as string[])
                      : []),
                    "session",
                  ]),
                ],
              },
            }
      return withClaudeDeferralMeta(withSession)
    })
}
