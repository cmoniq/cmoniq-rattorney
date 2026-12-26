import type { FeatureKey } from "../charter/features.js"
import { CLI_REFUSED } from "../logging/events.js"
import { reportRefusal } from "../logging/output.js"
import { refusalMessage } from "../logging/refusal-message.js"

const FEATURE_CLI_FLAGS: Readonly<Record<FeatureKey, string>> = {
  requests: "--requests",
  tasks: "--tasks",
  incidents: "--incidents",
  memories: "--memories",
  reqcoonLookup: "--reqcoon-lookup",
  commitGate: "--commit-gate",
  commitFormat: "--commit-format",
  worktrees: "--worktrees",
  pipelineWait: "--pipeline-wait",
  documentationWarning: "--documentation-warning",
  promptProvenance: "--prompt-provenance",
}

/** Refuse a CLI command group whose feature toggle is disabled in rattorney configuration. */
export function refuseDisabledFeature(group: string, feature: FeatureKey): number {
  reportRefusal(
    refusalMessage({
      verdict: `REFUSED: \`rattorney ${group}\` is disabled.`,
      cause: `Feature "${feature}" is disabled in rattorney configuration.`,
      wayOut: `Enable it with: rattorney config set ${FEATURE_CLI_FLAGS[feature]} true`,
    }),
    CLI_REFUSED,
  )
  return 1
}
