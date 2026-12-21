import { createServer } from "node:http"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import { parseMarkedJson } from "./work-cli-helpers.js"

/**
 * The rizzstructions service, as the publisher of rattorney sees it.
 *
 * The publisher speaks the HTTP protocol of the service: the address file names the service
 * and the state of a session travels in a POST. A test needs no service of the machine - it
 * needs one that records what it receives, and this is it.
 */

/** One publication the service received. */
export interface RecordedPublication {
  /** The program that owns the session. */
  readonly program: string
  /** The session the state belongs to. */
  readonly session: string
  /** The namespace the state travels in. */
  readonly namespace: string
  /** The state itself. */
  readonly value: Record<string, unknown>
}

/** The service the publisher of rattorney publishes to. */
export interface FakeService {
  /** The url the address file names. */
  readonly url: string
  /** Every publication the service received, in the order they arrived. */
  readonly publications: RecordedPublication[]
}

/** The key the service keeps the state of a session under. */
function stateKey(publication: {
  program: string
  session: string
  namespace: string
}): string {
  return `${publication.program}/${publication.session}/${publication.namespace}`
}

/** Answer a request of the service with a JSON body. */
function respond(
  response: { statusCode: number; setHeader: (k: string, v: string) => void; end: (body?: string) => void },
  status: number,
  body: unknown,
): void {
  response.statusCode = status
  response.setHeader("content-type", "application/json")
  response.end(JSON.stringify(body))
}

/**
 * Start a service that records the publications it receives.
 *
 * The address file is written into the state directory the publisher reads, so the publisher
 * finds this service the way it finds the service of the machine.
 */
export async function startFakeService(
  t: { after: (fn: () => void) => void },
  stateDir: string,
): Promise<FakeService> {
  const publications: RecordedPublication[] = []
  const values = new Map<string, Record<string, unknown>>()

  const server = createServer((request, response) => {
    if (request.method === "POST" && request.url === "/state") {
      let body = ""
      request.on("data", (chunk) => {
        body += chunk
      })
      request.on("end", () => {
        const publication = parseMarkedJson(body) as RecordedPublication
        publications.push(publication)
        values.set(stateKey(publication), publication.value ?? {})
        respond(response, 200, { ok: true })
      })
      return
    }
    if (request.method === "GET" && request.url?.startsWith("/state")) {
      const query = new URL(request.url, "http://localhost").searchParams
      const key = stateKey({
        program: query.get("program") ?? "",
        session: query.get("session") ?? "",
        namespace: query.get("namespace") ?? "",
      })
      respond(response, 200, { ok: true, value: values.get(key) })
      return
    }
    respond(response, 404, { ok: false })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as AddressInfo
  const url = `http://127.0.0.1:${address.port}`
  t.after(() => server.close())

  mkdirSync(stateDir, { recursive: true })
  writeFileSync(
    join(stateDir, "service.json"),
    JSON.stringify({ url, pid: process.pid, startedAt: new Date().toISOString() }, null, 2),
  )

  return { url, publications }
}

/**
 * The environment that points a publisher at the given service.
 *
 * The state directory is what the publisher reads to find the service; the program names the
 * owner of the sessions that the publisher publishes.
 */
export function serviceEnv(stateDir: string, program = "opencode"): NodeJS.ProcessEnv {
  return { ...process.env, RIZZSTRUCTIONS_STATE_DIR: stateDir, RATTORNEY_PROGRAM: program }
}
