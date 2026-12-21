import { srqsForRoute } from "../reqflect-map.js"
import {
  loadReqflect,
  type ReqflectHandler,
  type ReqflectHandlerRequest,
  type ReqflectHandlerResponse,
} from "../reqflect-runtime.js"

/**
 * The mount of reqflect in the HTTP service of rattorney.
 *
 * The service answers its own routes under the prefix `/reqflect` as well: the path
 * `/reqflect/health` is the route `/health` with the rows that govern it in the header
 * `X-Reqflect-Srqs`. The access of the caller stays the access of the caller — the
 * prefix changes the path, never the right.
 *
 * One route belongs to reqflect itself: `POST /reqflect/feedback`, the review and the
 * proposal that reqflect hands over to the service of Reqcoon (SRQ-RFL-007, SRQ-RFL-011).
 * The rows of the host travel in the declarations of the host, so the header is there
 * whether reqflect is installed or not (SRQ-RFL-003).
 */

/** The prefix under which the service answers its own routes. */
export const REQFLECT_PREFIX = "/reqflect"

/** The header that names the rows that govern the route. */
const SRQS_HEADER = "X-Reqflect-Srqs"

export interface ReqflectMountOptions {
  /** The path of the module of reqflect — absent means: look for it. */
  readonly modulePath?: string
  /** The root of the workspace the sink of reqflect writes into. */
  readonly root?: string
  /** The environment the module of reqflect reads. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface ReqflectMount {
  /** Whether reqflect is there — without it the feedback cannot be recorded. */
  readonly available: boolean
  /** The name of the header that names the rows. */
  readonly headerName: string
  /** Whether the path lies under the prefix of reqflect. */
  owns(path: string): boolean
  /** The route of the service that the path under the prefix names. */
  innerRoute(path: string): string | undefined
  /** The headers of the answer of a route — the rows that govern it. */
  headers(route: string): Record<string, string>
  /** The answer of reqflect itself, when it is there. */
  feedback(request: ReqflectHandlerRequest): Promise<ReqflectHandlerResponse | undefined>
}

/**
 * The mount of reqflect in the service.
 *
 * A service without reqflect keeps every route of its own: the mount then owns the paths
 * under the prefix, names the rows that govern them, and refuses the feedback that it
 * cannot hand over (SRQ-RFL-003).
 */
export async function createReqflectMount(options: ReqflectMountOptions): Promise<ReqflectMount> {
  const module = await loadReqflect(options.modulePath)
  const handler = module
    ? module.createReqflectHandler({
        ...(options.root ? { root: options.root } : {}),
        ...(options.env ? { env: options.env } : {}),
      })
    : undefined
  return {
    available: handler !== undefined,
    headerName: module?.SRQS_HEADER ?? SRQS_HEADER,
    owns: (path) => path === REQFLECT_PREFIX || path.startsWith(`${REQFLECT_PREFIX}/`),
    innerRoute: (path) => {
      if (!path.startsWith(`${REQFLECT_PREFIX}/`)) return undefined
      return path.slice(REQFLECT_PREFIX.length) || "/"
    },
    headers: (route) => ({ [module?.SRQS_HEADER ?? SRQS_HEADER]: JSON.stringify(srqsForRoute(route)) }),
    feedback: async (request) => (handler ? await handler(request) : undefined),
  }
}
