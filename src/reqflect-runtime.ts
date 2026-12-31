import { existsSync } from "node:fs"
import { delimiter, dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveWindowsExecutable } from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"

/**
 * The link to reqflect — the part of the pilot that is optional.
 *
 * Rattorney does not depend on reqflect: it looks for it, and when it is not there the
 * command line and the service keep the behaviour they had before (SRQ-RFL-003). The
 * module is loaded at runtime, so that a rattorney without reqflect needs neither the
 * package nor the types of it.
 *
 * The loader is the one of the pilot in Reqcoon, with the names of rattorney: the two
 * packages are published on their own, and a copy that a package carries is cheaper than
 * a dependency between two of them.
 */

/** Where the environment may name the module of reqflect. */
const REQFLECT_MODULE_ENV = "RATTORNEY_REQFLECT_MODULE"

/** Where the environment may name the program of reqflect. */
const REQFLECT_BIN_ENV = "RATTORNEY_REQFLECT_BIN"

/** A request of a host, as reqflect reads it. */
export interface ReqflectHandlerRequest {
  readonly method: string
  readonly path: string
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>
  readonly body?: string
}

/** An answer of reqflect, as a host writes it. */
export interface ReqflectHandlerResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/** The handler of the routes of reqflect — nothing means "not a route of reqflect". */
export type ReqflectHandler = (
  request: ReqflectHandlerRequest,
) => Promise<ReqflectHandlerResponse | undefined>

/** The settings that the handler of reqflect takes. */
export interface ReqflectHandlerOptions {
  readonly root?: string
  readonly routeSrqs?: Readonly<Record<string, readonly string[]>>
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** The part of the module of reqflect that the hosts use. */
export interface ReqflectModule {
  createReqflectHandler(options?: ReqflectHandlerOptions): ReqflectHandler
  readonly SRQS_HEADER?: string
}

/**
 * The places where the module of reqflect may live.
 *
 * The sibling package comes first: a checkout that holds both packages finds reqflect
 * without a path in the environment. The two depths cover the compiled file
 * (`dist/src/…`) and the source (`src/…`).
 */
function siblingModules(): string[] {
  const here = dirname(fileURLToPath(import.meta.url))
  return [
    resolve(here, "../../../reqflect/dist/src/index.js"),
    resolve(here, "../../reqflect/dist/src/index.js"),
  ].filter((candidate) => existsSync(candidate))
}

/**
 * The module of reqflect, when it is there.
 *
 * A host that names the module names it: a name that points at nothing means that
 * reqflect is not there, and the host keeps its own behaviour (SRQ-RFL-003). Without a
 * name the sibling package is looked for.
 */
export async function loadReqflect(explicit?: string): Promise<ReqflectModule | undefined> {
  const named = explicit ?? process.env[REQFLECT_MODULE_ENV]
  if (named !== undefined && named.length > 0) {
    return existsSync(named) ? await importModule(named) : undefined
  }
  for (const candidate of siblingModules()) {
    const module = await importModule(candidate)
    if (module) return module
  }
  return undefined
}

/** The module of reqflect at a path, when it can be loaded. */
async function importModule(path: string): Promise<ReqflectModule | undefined> {
  try {
    connectTo("reqflect", "cli")
    const loaded = (await import(pathToFileURL(path).href)) as Partial<ReqflectModule>
    if (typeof loaded.createReqflectHandler === "function") return loaded as ReqflectModule
  } catch {
    // A module that throws while it loads is treated as a module that is not there.
  }
  return undefined
}

/**
 * The program of reqflect, when it is there.
 *
 * A host that names the program names it: a name that points at nothing means that
 * reqflect is not there. A name without a path is looked for in the PATH.
 */
export function resolveReqflectBinary(explicit?: string): string | undefined {
  const named = explicit ?? process.env[REQFLECT_BIN_ENV]
  if (named !== undefined && named.length > 0) {
    const hasPathSep =
      named.includes("/") || (process.platform === "win32" && (named.includes("\\") || /^[A-Za-z]:/.test(named)))
    if (hasPathSep) return existsSync(named) ? named : undefined
    return findOnPath(named)
  }
  const here = dirname(fileURLToPath(import.meta.url))
  for (const candidate of [
    resolve(here, "../../../reqflect/dist/src/cli.js"),
    resolve(here, "../../reqflect/dist/src/cli.js"),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return findOnPath("reqflect")
}

/** The program of reqflect in the PATH of the process. */
function findOnPath(name: string): string | undefined {
  if (process.platform === "win32") {
    return resolveWindowsExecutable(name, process.env)
  }
  const entries = (process.env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0)
  for (const entry of entries) {
    const candidate = resolve(entry, name)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * The way to call the program of reqflect.
 *
 * The compiled program is a JavaScript file without the bit of execution: node runs it.
 */
export function reqflectInvocation(binary: string, args: readonly string[]): { command: string; args: string[] } {
  if (binary.endsWith(".js")) return { command: process.execPath, args: [binary, ...args] }
  return { command: binary, args: [...args] }
}
