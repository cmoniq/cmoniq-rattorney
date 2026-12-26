import type { DecisionInput } from "../core/engine.js"
import type { Store } from "../store/types.js"
import type { ContractStateSettledItem } from "./contract-state.js"

/** What the settled decisions mean - the fact the contract state carries to the service. */
export async function settledItems(
  decisions: readonly DecisionInput[],
  store: Store,
): Promise<ContractStateSettledItem[]> {
  const items: ContractStateSettledItem[] = []
  for (const decision of decisions) {
    if (!decision.request) continue
    const record = await store.findMessageByRequestId(decision.request)
    const request = record?.requests.find((entry) => entry.id === decision.request)
    const meaning =
      request?.reading?.["requested-action"]?.trim() || request?.reading?.["expected-result"]?.trim()
    const validation = request?.validation
    const commitUnlocked = Boolean(validation?.validatedTree && validation?.validatedPaths?.length)
    if (meaning) items.push({ meaning, kind: decision.kind, commitUnlocked })
  }
  return items
}
