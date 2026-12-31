import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { MemoryStore } from "../src/store/memory.js"
import { DEFAULT_MODELS_CACHE_TTL_MS } from "../src/ui/launch-quotapus.js"
import { startRattorneyUiServer } from "../src/ui/server.js"

describe("rattorney UI quotapus slider endpoint (WF-RAT-03)", () => {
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

  it("never triggers CLI model discovery on GET /api/quotapus, coalesces concurrent requests, and caches CLI models across hours", async () => {
    const store = new MemoryStore()
    await store.init()
    let nowMs = Date.parse("2026-12-30T02:00:00.000Z")
    const fakeBins: Record<string, string> = {
      ghostty: "/usr/bin/ghostty",
      bash: "/bin/bash",
      opencode: "/opt/bin/opencode",
      claude: "/opt/bin/claude",
      agy: "/opt/bin/agy",
      codex: "/opt/bin/codex",
    }

    let adviseFetches = 0
    let releaseAdvise: (() => void) | undefined
    const waitAdviseGate = (): Promise<void> =>
      new Promise((resolve) => {
        releaseAdvise = resolve
      })
    let gateAdvise = false

    const fakeFetch: typeof fetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith("/v1/advise")) {
        adviseFetches += 1
        if (gateAdvise) {
          gateAdvise = false
          await waitAdviseGate()
        }
        return new Response(
          JSON.stringify({
            readAt: new Date(nowMs).toISOString(),
            strategy: "weekly-pressure-first",
            recommended: [
              {
                rank: 1,
                subscription: "google",
                label: "Google",
                pool: "gemini",
                usableShareLeft: 0.72,
                fiveHourActive: false,
                reason: "72% week left",
              },
            ],
            excluded: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url.endsWith("/limits")) {
        return new Response(JSON.stringify({ subscriptions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ data: [{ id: "MiniMax-M3.1" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }) as typeof fetch

    const discoverCalls: string[] = []
    let releaseDiscover: (() => void) | undefined
    let gateDiscover = false
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => nowMs,
      env: {
        CMONIQ_TOOLS_FILE: "/nonexistent/cmoniq-tools.json",
        RATTORNEY_QUOTAPUS_URL: "http://127.0.0.1:18791",
      },
      launcher: {
        config: {},
        resolveBinary: (cmd) => fakeBins[cmd],
      },
      launchOptions: {
        fetchImpl: fakeFetch,
        discoverCliModels: async (ide) => {
          discoverCalls.push(ide)
          if (gateDiscover && ide === "antigravity") {
            gateDiscover = false
            await new Promise<void>((resolve) => {
              releaseDiscover = resolve
            })
          }
          if (ide === "antigravity") {
            return [{ id: "gemini-4-neon-high", label: "Gemini Neon (High)", source: "cli", subscription: "google" }]
          }
          return []
        },
      },
    })

    try {
      // 1. Concurrent GET /api/quotapus calls coalesce upstream quotapus HTTP fetches and NEVER run discoverCliModels.
      gateAdvise = true
      const qReq1 = fetch(`${server.url}api/quotapus`)
      const qReq2 = fetch(`${server.url}api/quotapus`)
      while (!releaseAdvise) await new Promise((r) => setTimeout(r, 5))
      releaseAdvise()
      const [qRes1, qRes2] = await Promise.all([qReq1, qReq2])
      assert.equal(qRes1.status, 200)
      assert.equal(qRes2.status, 200)
      assert.equal(adviseFetches, 1, "concurrent /api/quotapus calls must coalesce into one upstream quotapus fetch")
      assert.deepEqual(discoverCalls, [], "GET /api/quotapus must never invoke discoverCliModels")

      // Even advancing 10 minutes + explicit ?refresh=1 on /api/quotapus refreshes quotapus without touching CLI discovery.
      nowMs += 10 * 60_000
      const qRefresh = await fetch(`${server.url}api/quotapus?refresh=1`)
      assert.equal(qRefresh.status, 200)
      assert.equal(adviseFetches, 2)
      assert.deepEqual(discoverCalls, [], "GET /api/quotapus?refresh=1 must never invoke discoverCliModels")

      // 2. Calling GET /api/launch/options 2s later (inside 15s raw quotapus cache) discovers CLI models once,
      //    coalesces concurrent tabs into a single discovery pass, reuses the cached raw quotapus snapshot,
      //    and immediately enriches topSuggestion.model with the discovered CLI model.
      nowMs += 2_000
      gateDiscover = true
      const optReq1 = fetch(`${server.url}api/launch/options`)
      const optReq2 = fetch(`${server.url}api/launch/options`)
      while (!releaseDiscover) await new Promise((r) => setTimeout(r, 5))
      releaseDiscover()
      const [optRes1, optRes2] = await Promise.all([optReq1, optReq2])
      assert.equal(optRes1.status, 200)
      assert.equal(optRes2.status, 200)
      const optData1 = (await optRes1.json()) as { quotapus: { topSuggestion?: { ide: string; model?: string } } }
      const optData2 = (await optRes2.json()) as { quotapus: { topSuggestion?: { ide: string; model?: string } } }
      assert.equal(optData1.quotapus.topSuggestion?.model, "gemini-4-neon-high")
      assert.equal(optData2.quotapus.topSuggestion?.model, "gemini-4-neon-high")
      assert.equal(adviseFetches, 2, "must reuse still-fresh 15s raw quotapus snapshot")
      const agyDiscoverCount = () => discoverCalls.filter((id) => id === "antigravity").length
      assert.equal(agyDiscoverCount(), 1, "concurrent /api/launch/options calls must coalesce into one discovery pass")

      // Subsequent GET /api/quotapus reuses cached CLI models without rediscovering.
      const qAfter = (await (await fetch(`${server.url}api/quotapus`)).json()) as {
        quotapus: { topSuggestion?: { model?: string } }
      }
      assert.equal(qAfter.quotapus.topSuggestion?.model, "gemini-4-neon-high")
      assert.equal(agyDiscoverCount(), 1)

      // 3. Advancing past the old 5-minute TTL (up to 6h - 1ms) still serves cached CLI models.
      nowMs += DEFAULT_MODELS_CACHE_TTL_MS - 1_000
      const optWarm = await fetch(`${server.url}api/launch/options`)
      assert.equal(optWarm.status, 200)
      assert.equal(agyDiscoverCount(), 1, "CLI models must stay cached across multi-hour window")

      // Explicit ?refresh=1 forces rediscovery.
      const optForced = await fetch(`${server.url}api/launch/options?refresh=1`)
      assert.equal(optForced.status, 200)
      assert.equal(agyDiscoverCount(), 2, "explicit ?refresh=1 on /api/launch/options must rediscover CLI models")

      // Advancing past DEFAULT_MODELS_CACHE_TTL_MS expires cache on next /api/launch/options.
      nowMs += DEFAULT_MODELS_CACHE_TTL_MS + 1_000
      const optExpired = await fetch(`${server.url}api/launch/options`)
      assert.equal(optExpired.status, 200)
      assert.equal(agyDiscoverCount(), 3, "expired models cache must refresh on /api/launch/options")
    } finally {
      await server.close()
    }
  })
})
