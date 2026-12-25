import test from "node:test"
import assert from "node:assert/strict"
import {
  handleRattorneyMcpRequest,
  MemoryStore,
  type RattorneyMcpDeps,
  RequestContractEngine,
  WorkEngine,
} from "../src/index.js"

function parseAckJson(text: string): Record<string, unknown> {
  const lines = text.trim().split("\n")
  return JSON.parse(lines[lines.length - 1] ?? "{}") as Record<string, unknown>
}

function makeDeps(overrides: Partial<RattorneyMcpDeps> = {}): RattorneyMcpDeps {
  const store = new MemoryStore()
  return {
    engine: new RequestContractEngine(store),
    store,
    work: new WorkEngine(store),
    defaultSession: "ses_iso",
    warn: () => {},
    ...overrides,
  }
}

test("validate_request, clarify_request, and close_requests resolve ISO-colon/dot timestamp request IDs and single-open batch omission while failing closed on unknown/ambiguous IDs", async () => {
  const deps = makeDeps()
  await deps.engine.recordPrompt({ session: "ses_iso", prompt: "fix case-insensitive language tags" })

  const readRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session: "ses_iso",
          requests: [
            { "requested-action": "Normalize prism language tags", "expected-result": "Uppercase tags highlight" },
            { "requested-action": "Normalize themeConfig options", "expected-result": "options.test.ts passes" },
          ],
        },
      },
    },
    deps,
  )
  const readPayload = parseAckJson((readRes?.result as { content: Array<{ text: string }> }).content[0].text) as {
    requests: Array<{ id: string }>
  }
  const [r1, r2] = readPayload.requests.map((r) => r.id)
  // Convert canonical `YYYY-MM-DDTHH-MM-SS-mmmZ_rN` into ISO-colon (`HH:MM:SS-mmmZ`) and full ISO (`HH:MM:SS.mmmZ`).
  const isoColonR1 = r1.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3}Z_r\d+)$/, "T$1:$2:$3-$4")
  const isoFullR2 = r2.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3}Z_r\d+)$/, "T$1:$2:$3.$4")
  assert.notEqual(isoColonR1, r1)
  assert.notEqual(isoFullR2, r2)

  // Negative boundary: wrong timestamp still fails closed (never guesses).
  const wrongTs = r1.replace(/Z_r1$/, "Z_r99")
  const wrongRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: { session: "ses_iso", request: wrongTs, verdict: "completed", evidence: "checked" },
      },
    },
    deps,
  )
  assert.match((wrongRes?.result as { content: Array<{ text: string }> }).content[0].text, /ERROR: no request/)

  // Negative boundary: non-ID title string still fails closed.
  const titleRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: { session: "ses_iso", request: "Normalize prism language tags", verdict: "completed", evidence: "checked" },
      },
    },
    deps,
  )
  assert.match((titleRes?.result as { content: Array<{ text: string }> }).content[0].text, /ERROR: no request/)

  // Negative boundary: single-entry validations[] omitting request is refused when 2+ unvalidated requests are open.
  const ambigBatch = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: { session: "ses_iso", validations: [{ verdict: "completed", evidence: "done" }] },
      },
    },
    deps,
  )
  assert.match((ambigBatch?.result as { content: Array<{ text: string }> }).content[0].text, /requires non-empty "request"/)

  // clarify_request resolves ISO-colon timestamp variant to canonical r1.
  const clarRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "clarify_request",
        arguments: { session: "ses_iso", request: isoColonR1, questions: ["Normalize defaultLanguage too?"] },
      },
    },
    deps,
  )
  assert.match((clarRes?.result as { content: Array<{ text: string }> }).content[0].text, new RegExp(`recorded on ${r1}`))

  // Single-item validate_request resolves ISO-colon timestamp variant to canonical r1.
  const val1 = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: { session: "ses_iso", request: isoColonR1, verdict: "completed", evidence: "prism tests pass" },
      },
    },
    deps,
  )
  const val1Text = (val1?.result as { content: Array<{ text: string }> }).content[0].text
  assert.match(val1Text, new RegExp(`Validation recorded on ${r1}`))

  // Batch validations[] resolves full ISO-8601 (`:` and `.`) variant to canonical r2.
  const val2 = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "ses_iso",
          validations: [{ request: isoFullR2, verdict: "completed", evidence: "options tests pass" }],
        },
      },
    },
    deps,
  )
  const val2Text = (val2?.result as { content: Array<{ text: string }> }).content[0].text
  assert.match(val2Text, new RegExp(`Validation recorded on ${r2}`))
  assert.match(val2Text, /rattorney\.validation/)

  // close_requests resolves ISO-colon variant and reports canonical id.
  const closeRes = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "close_requests", arguments: { session: "ses_iso", requestIds: [isoColonR1], kind: "accepted" } },
    },
    deps,
  )
  assert.match((closeRes?.result as { content: Array<{ text: string }> }).content[0].text, /1 request\(s\) concluded/)

  // Single-entry batch validations[] omitting request auto-resolves when exactly 1 unvalidated request is open.
  await deps.engine.recordPrompt({ session: "ses_single_batch", prompt: "single task" })
  const readSingle = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "read_request",
        arguments: {
          session: "ses_single_batch",
          requests: [{ "requested-action": "Do single task", "expected-result": "Passes" }],
        },
      },
    },
    deps,
  )
  const singleId = (
    parseAckJson((readSingle?.result as { content: Array<{ text: string }> }).content[0].text) as {
      requests: Array<{ id: string }>
    }
  ).requests[0].id
  const autoBatch = await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "validate_request",
        arguments: {
          session: "ses_single_batch",
          validations: [{ verdict: "completed", evidence: "verified" }],
        },
      },
    },
    deps,
  )
  const autoText = (autoBatch?.result as { content: Array<{ text: string }> }).content[0].text
  assert.match(autoText, new RegExp(`Validation recorded on ${singleId}`))
})
