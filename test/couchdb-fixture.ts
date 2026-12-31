import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer } from "node:net"

/**
 * The image the fixture runs - the same release the remote server runs, named by its digest.
 */
const COUCHDB_IMAGE =
  "couchdb:3.5.3@sha256:0ba6b4b8dd823232185fa2c7de04634b925be62f97c9b7cbece7dd9119470e17"

/** A CouchDB that belongs to one test run and leaves with it. */
export interface CouchdbFixture {
  /** The address of the container on the loopback. */
  url: string
  username: string
  adminPassword: string
  /** Remove the container. */
  stop: () => void
}

/**
 * Find a free TCP port on the loopback.
 *
 * The port is free when the socket is released, so a parallel test run may pick the same
 * one in the rarest case; the container name carries a random suffix, and a clash shows up
 * as a failed pull rather than as a silent mix of two databases.
 */
async function findFreePort(): Promise<number> {
  const server = createServer()
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        server.close()
        reject(new Error("the loopback did not hand out a port"))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

/**
 * Wait until the container answers its liveness probe.
 *
 * The container is healthy when `/_up` answers; the loop polls instead of sleeping a fixed
 * time, so a slow start does not become a flaky test.
 */
async function waitForCouchdb(url: string, attempts = 60): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(`${url}/_up`)
      if (response.ok) return true
    } catch {
      // The container is not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

/**
 * Start a throwaway CouchDB in a container.
 *
 * The workstation's own database was retired with the cutover to the remote server, so the test
 * brings its own: its own credentials, its own port, removed again when the test ends. The
 * test never talks to a store of the machine - and when docker is not there, it says so
 * and skips instead of reaching for one.
 */
export async function startCouchdbFixture(): Promise<CouchdbFixture | undefined> {
  let dockerAvailable = true
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore" })
  } catch {
    dockerAvailable = false
  }
  if (!dockerAvailable) return undefined

  const port = await findFreePort()
  const name = `rattorney-test-couchdb-${randomBytes(4).toString("hex")}`
  const username = "admin"
  const adminPassword = randomBytes(16).toString("hex")

  try {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "--detach",
        "--name",
        name,
        "--env",
        `COUCHDB_USER=${username}`,
        "--env",
        `COUCHDB_PASSWORD=${adminPassword}`,
        "--publish",
        `127.0.0.1:${port}:5984`,
        COUCHDB_IMAGE,
      ],
      { stdio: "ignore" },
    )
  } catch {
    return undefined
  }

  const url = `http://127.0.0.1:${port}`
  const stop = () => {
    try {
      execFileSync("docker", ["rm", "--force", name], { stdio: "ignore" })
    } catch {
      // The container is already gone.
    }
  }

  if (!(await waitForCouchdb(url))) {
    stop()
    return undefined
  }

  return { url, username, adminPassword, stop }
}
