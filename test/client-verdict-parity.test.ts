import assert from "node:assert/strict"
import test from "node:test"
import { MemoryStore, RequestContractEngine, WorkEngine } from "../src/index.js"
import { createGuidanceEndpoint, GUIDANCE_MODES } from "./guidance-mode-fixture.js"
import { invokeClaimClient, invokeValidateClient } from "./parity-client-fixture.js"

/**
 * §3 Cross-client and guidance-independence verdict parity: claim task & validate request (`t-79e6c4`).
 *
 * Proves that with the store reachable and identical policy, inputs, and work state, every
 * Rattorney client offering `claim task` or `validate request` reaches the identical verdict,
 * blocker, and SRQ-RAT-209 reply contents whether rizzstructions guidance is connected, absent,
 * interrupted mid-session, or reconnected.
 */

const CLAIM_CLIENTS = ["cli", "mcp", "http-rest", "http-mcp"] as const
const VALIDATE_CLIENTS = ["cli", "mcp", "http-mcp"] as const

test("§3 parity — claim task: CLI, MCP, HTTP REST, and HTTP MCP reach identical grant and refusal verdicts across all guidance modes (SRQ-RAT-011)", async (t) => {
  const endpoints = await Promise.all(GUIDANCE_MODES.map((mode) => createGuidanceEndpoint(mode)))
  t.after(async () => {
    for (const endpoint of endpoints) await endpoint.close()
  })

  interface ClaimScenario {
    readonly name: string
    readonly expectedGranted: boolean
    readonly blockerPattern?: RegExp
    readonly seed: (store: MemoryStore, work: WorkEngine) => Promise<string>
  }

  const scenarios: readonly ClaimScenario[] = [
    {
      name: "open ready task is granted",
      expectedGranted: true,
      seed: async (_store, work) => {
        const created = await work.createTask({ title: "Parity open task", project: "rattorney", status: "open" })
        assert.equal(created.ok, true)
        return created.value!.id
      },
    },
    {
      name: "foreign active claim is refused with same holder blocker",
      expectedGranted: false,
      blockerPattern: /ses-holder|claimed|active/i,
      seed: async (_store, work) => {
        const created = await work.createTask({ title: "Parity held task", project: "rattorney", status: "open" })
        assert.equal(created.ok, true)
        const claimed = await work.claimTask({ taskId: created.value!.id, sessionId: "ses-holder" })
        assert.equal(claimed.ok, true)
        return created.value!.id
      },
    },
    {
      name: "backlog task is refused instructing move to open",
      expectedGranted: false,
      blockerPattern: /backlog.*open|open.*first/i,
      seed: async (_store, work) => {
        const created = await work.createTask({ title: "Parity backlog task", project: "rattorney", status: "backlog" })
        assert.equal(created.ok, true)
        return created.value!.id
      },
    },
    {
      name: "task blocked by open predecessor is refused naming blocker",
      expectedGranted: false,
      blockerPattern: /blocked|predecessor|open/i,
      seed: async (_store, work) => {
        const pred = await work.createTask({ title: "Predecessor blocker", project: "rattorney", status: "open" })
        assert.equal(pred.ok, true)
        const child = await work.createTask({
          title: "Blocked child task",
          project: "rattorney",
          status: "open",
          blockedBy: [pred.value!.id],
        })
        assert.equal(child.ok, true)
        return child.value!.id
      },
    },
    {
      name: "task conflicting with ongoing task is refused naming conflict",
      expectedGranted: false,
      blockerPattern: /conflict/i,
      seed: async (_store, work) => {
        const running = await work.createTask({ title: "Ongoing conflicting task", project: "rattorney", status: "open" })
        assert.equal(running.ok, true)
        const claimed = await work.claimTask({ taskId: running.value!.id, sessionId: "ses-rival" })
        assert.equal(claimed.ok, true)
        const target = await work.createTask({
          title: "Conflicting candidate",
          project: "rattorney",
          status: "open",
          conflictsWith: [running.value!.id],
        })
        assert.equal(target.ok, true)
        return target.value!.id
      },
    },
  ]

  for (const scenario of scenarios) {
    for (const endpoint of endpoints) {
      for (const client of CLAIM_CLIENTS) {
        const store = new MemoryStore()
        const work = new WorkEngine(store)
        const taskId = await scenario.seed(store, work)

        const verdict = await invokeClaimClient(client, store, { taskId, sessionId: "ses-worker" }, endpoint.env)

        assert.equal(
          verdict.granted,
          scenario.expectedGranted,
          `${scenario.name} [${client} / ${endpoint.mode}]: unexpected verdict (${verdict.detail})`,
        )

        const storedAfter = (await store.getTask(taskId))?.value
        assert.ok(storedAfter)
        if (scenario.expectedGranted) {
          assert.equal(storedAfter.status, "ongoing", `[${client} / ${endpoint.mode}] status`)
          assert.equal(storedAfter.claim?.sessionId, "ses-worker", `[${client} / ${endpoint.mode}] claim session`)
          assert.equal(storedAfter.claim?.attempt, 1, `[${client} / ${endpoint.mode}] claim attempt`)
        } else {
          assert.match(
            verdict.detail,
            scenario.blockerPattern!,
            `${scenario.name} [${client} / ${endpoint.mode}] blocker text mismatch: ${verdict.detail}`,
          )
          assert.notEqual(
            storedAfter.claim?.sessionId,
            "ses-worker",
            `${scenario.name} [${client} / ${endpoint.mode}] refused claim must not assign ses-worker`,
          )
        }
      }
    }
  }
})

test("§3 parity — validate request: CLI, MCP, and HTTP MCP reach identical recorded/refused verdicts and SRQ-RAT-209 reply contents across all guidance modes", async (t) => {
  const endpoints = await Promise.all(GUIDANCE_MODES.map((mode) => createGuidanceEndpoint(mode)))
  t.after(async () => {
    for (const endpoint of endpoints) await endpoint.close()
  })

  async function seedOpenRequest(
    store: MemoryStore,
    opts: { readonly holds?: string[] } = {},
  ): Promise<{ readonly sessionId: string; readonly requestId: string }> {
    const sessionId = "ses-validate-parity"
    const engine = new RequestContractEngine(store)
    await engine.recordPrompt({ session: sessionId, prompt: "Ship parity validation" })
    const reading = await engine.recordReading({
      session: sessionId,
      requests: [
        {
          title: "Verify invoice total",
          "requested-action": "Check invoice total calculation",
          "expected-result": "Invoice total matches line items",
          ...(opts.holds ? { holds: opts.holds } : {}),
        },
      ],
    })
    assert.equal(reading.ok, true, reading.message)
    return { sessionId, requestId: reading.raisedIds![0]! }
  }

  for (const endpoint of endpoints) {
    for (const client of VALIDATE_CLIENTS) {
      // 1. Completed with observed evidence -> recorded + SRQ-RAT-209 closing state.
      {
        const store = new MemoryStore()
        const { sessionId, requestId } = await seedOpenRequest(store)
        const verdict = await invokeValidateClient(
          client,
          store,
          { sessionId, requestId, verdict: "completed", evidence: "unit test confirmed exact sum 42.00" },
          endpoint.env,
        )
        assert.equal(verdict.recorded, true, `[${client} / ${endpoint.mode}] completed: ${verdict.text}`)
        assert.match(verdict.text, /Verify invoice total/, `[${client} / ${endpoint.mode}] reply names title`)
        assert.match(verdict.text, /Closing state: no request blocks it/, `[${client} / ${endpoint.mode}] closing state`)
        const record = await store.findMessageByRequestId(requestId)
        const req = record?.requests.find((r) => r.id === requestId)
        assert.equal(req?.state, "accepted")
        assert.equal(req?.validation?.verdict, "completed")
        assert.equal(req?.validation?.evidence, "unit test confirmed exact sum 42.00")
      }

      // 2. Judgement-needed with open request hold -> recorded + ACTION REQUIRED naming hold (SRQ-RAT-209).
      {
        const store = new MemoryStore()
        const { sessionId, requestId } = await seedOpenRequest(store, { holds: ["run the billing migration"] })
        const verdict = await invokeValidateClient(
          client,
          store,
          {
            sessionId,
            requestId,
            verdict: "judgement-needed",
            evidence: "drafted migration SQL; awaiting approval before execution",
          },
          endpoint.env,
        )
        assert.equal(verdict.recorded, true, `[${client} / ${endpoint.mode}] hold judgement: ${verdict.text}`)
        assert.match(verdict.text, /ACTION REQUIRED/, `[${client} / ${endpoint.mode}] open hold requires action`)
        assert.match(verdict.text, /run the billing migration/, `[${client} / ${endpoint.mode}] open hold named`)
      }

      // 3. Judgement-needed with armed no-reply default and no open holds -> SAFE TO CLOSE (SRQ-RAT-209).
      {
        const store = new MemoryStore()
        const { sessionId, requestId } = await seedOpenRequest(store)
        const verdict = await invokeValidateClient(
          client,
          store,
          {
            sessionId,
            requestId,
            verdict: "judgement-needed",
            evidence: "defaulted to standard rounding after 24h",
            onNoReply: { kind: "accepted", afterHours: 24, reason: "standard rounding matches billing spec" },
          },
          endpoint.env,
        )
        assert.equal(verdict.recorded, true, `[${client} / ${endpoint.mode}] default-backed judgement: ${verdict.text}`)
        assert.match(verdict.text, /SAFE TO CLOSE/, `[${client} / ${endpoint.mode}] default-backed closing state`)
        assert.match(verdict.text, /standard rounding matches billing spec/)
      }

      // 4. Refused: invalid verdict -> identical blocker across all clients and guidance modes.
      {
        const store = new MemoryStore()
        const { sessionId, requestId } = await seedOpenRequest(store)
        const verdict = await invokeValidateClient(
          client,
          store,
          { sessionId, requestId, verdict: "done", evidence: "invalid verdict should refuse" },
          endpoint.env,
        )
        assert.equal(verdict.recorded, false, `[${client} / ${endpoint.mode}] invalid verdict must refuse`)
        assert.match(verdict.text, /completed.*judgement-needed/i, `[${client} / ${endpoint.mode}] invalid verdict`)
        assert.doesNotMatch(verdict.text, /Closing state: no request blocks it|SAFE TO CLOSE|ACTION REQUIRED/)
        const record = await store.findMessageByRequestId(requestId)
        assert.equal(record?.requests.find((r) => r.id === requestId)?.state, "open")
      }

      // 5. Refused: onNoReply supplied on completed verdict -> identical blocker across all clients.
      {
        const store = new MemoryStore()
        const { sessionId, requestId } = await seedOpenRequest(store)
        const verdict = await invokeValidateClient(
          client,
          store,
          {
            sessionId,
            requestId,
            verdict: "completed",
            evidence: "all tests green",
            onNoReply: { kind: "accepted", afterHours: 24, reason: "should be refused on completed" },
          },
          endpoint.env,
        )
        assert.equal(verdict.recorded, false, `[${client} / ${endpoint.mode}] onNoReply on completed must refuse`)
        assert.match(verdict.text, /onNoReply.*judgement-needed/i)
        const record = await store.findMessageByRequestId(requestId)
        assert.equal(record?.requests.find((r) => r.id === requestId)?.state, "open")
      }

      // 6. Refused: carried undecided judgement-needed request stops validation identically (SRQ-RAT-126).
      {
        const store = new MemoryStore()
        const { sessionId, requestId: carriedId } = await seedOpenRequest(store)
        const engine = new RequestContractEngine(store)
        assert.equal(
          (await engine.recordValidation({
            session: sessionId,
            requestId: carriedId,
            verdict: "judgement-needed",
            evidence: "awaiting developer choice",
          })).ok,
          true,
        )
        await new Promise((resolveWait) => setTimeout(resolveWait, 5))
        await engine.recordPrompt({ session: sessionId, prompt: "Also update the summary footer" })
        const secondRead = await engine.recordReading({
          session: sessionId,
          requests: [
            { title: "Update summary footer", "requested-action": "Update footer copy", "expected-result": "Footer matches" },
          ],
        })
        assert.equal(secondRead.ok, true, secondRead.message)
        const secondRequestId = secondRead.raisedIds![0]!

        const verdict = await invokeValidateClient(
          client,
          store,
          { sessionId, requestId: secondRequestId, verdict: "completed", evidence: "footer updated" },
          endpoint.env,
        )
        assert.equal(verdict.recorded, false, `[${client} / ${endpoint.mode}] carried undecided judgement must refuse`)
        assert.match(verdict.text, new RegExp(`carries judgement-needed.*${carriedId}`, "i"))
        const record = await store.findMessageByRequestId(secondRequestId)
        assert.equal(record?.requests.find((r) => r.id === secondRequestId)?.state, "open")
      }

      // 7. Refused: unknown request id -> identical not-found blocker.
      {
        const store = new MemoryStore()
        const { sessionId } = await seedOpenRequest(store)
        const verdict = await invokeValidateClient(
          client,
          store,
          { sessionId, requestId: "2026-12-31T00-00-00-000Z_r99", verdict: "completed", evidence: "verified" },
          endpoint.env,
        )
        assert.equal(verdict.recorded, false, `[${client} / ${endpoint.mode}] unknown id must refuse`)
        assert.match(verdict.text, /not found|no request|unknown/i)
      }
    }
  }
})
