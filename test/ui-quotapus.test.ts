import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { MemoryStore } from "../src/store/memory.js"
import { startRattorneyUiServer } from "../src/ui/server.js"

describe("rattorney UI quotapus slider endpoint", () => {
  it("serves read-only GET /api/quotapus with structured burn-pace and excluded limits, rejecting mutations", async () => {
    const store = new MemoryStore()
    await store.init()
    const nowMs = Date.parse("2026-12-26T22:00:00.000Z")
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => nowMs,
      launchOptions: {
        discoverCliModels: async () => [],
        fetchImpl: (async (input: string | URL) => {
          const url = String(input)
          if (url.endsWith("/v1/advise")) {
            return new Response(
              JSON.stringify({
                readAt: "2026-12-26T22:00:00.000Z",
                strategy: "weekly-pressure-first",
                paceAdjusted: true,
                recommended: [
                  {
                    rank: 1,
                    subscription: "google",
                    label: "Google",
                    pool: "gemini",
                    usableShareLeft: 0.6,
                    weeklyPressurePerHour: 0.0151,
                    week: { shareLeft: 0.65, hoursUntilReset: 42 },
                    fiveHour: { shareLeft: 0.6, hoursUntilReset: 0.7 },
                    fiveHourActive: true,
                    burn: {
                      paceStatus: "underburning",
                      burnRatePerHour: 0.0111,
                      projectedUnusedAtReset: 0.17,
                      reason: "burning 1.11%/h (need 1.51%/h)",
                    },
                    reason: "65% week left",
                  },
                ],
                excluded: [
                  {
                    subscription: "claude",
                    label: "Claude",
                    pool: "general",
                    kind: "exhausted",
                    reason: "5h window exhausted",
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            )
          }
          if (url.endsWith("/limits")) {
            return new Response(
              JSON.stringify({
                subscriptions: [
                  {
                    id: "claude",
                    windows: [
                      { model: "general", window: "5h", state: "known", shareLeft: 0, resetAt: "2026-12-26T22:40:00.000Z" },
                      { model: "general", window: "week", state: "known", shareLeft: 0.05, resetAt: "2026-12-27T08:00:00.000Z" },
                    ],
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            )
          }
          return new Response(JSON.stringify({ data: [{ id: "MiniMax-M3.1" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        }) as typeof fetch,
      },
    })
    try {
      const res = await fetch(`${server.url}api/quotapus`)
      assert.equal(res.status, 200)
      const data = (await res.json()) as {
        readOnly: boolean
        quotapus: {
          state: string
          recommended: Array<{
            subscription: string
            usableShareLeft: number
            weeklyPressurePerHour?: number
            burnRatePerHour?: number
            projectedUnusedAtReset?: number
          }>
          excluded: Array<{
            subscription: string
            fiveHourShareLeft?: number
            weekShareLeft?: number
          }>
        }
      }
      assert.equal(data.readOnly, true)
      assert.equal(data.quotapus.state, "online")
      assert.equal(data.quotapus.recommended[0]?.subscription, "google")
      assert.equal(data.quotapus.recommended[0]?.burnRatePerHour, 0.0111)
      assert.equal(data.quotapus.recommended[0]?.weeklyPressurePerHour, 0.0151)
      assert.equal(data.quotapus.recommended[0]?.projectedUnusedAtReset, 0.17)
      assert.equal(data.quotapus.excluded[0]?.subscription, "claude")
      assert.equal(data.quotapus.excluded[0]?.fiveHourShareLeft, 0)
      assert.equal(data.quotapus.excluded[0]?.weekShareLeft, 0.05)

      assert.equal((await fetch(`${server.url}api/quotapus`, { method: "HEAD" })).status, 200)
      assert.equal((await fetch(`${server.url}api/quotapus`, { method: "POST" })).status, 405)
    } finally {
      await server.close()
    }
  })
})
