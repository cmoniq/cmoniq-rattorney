import { newMarkId } from "./context-marks.js"
import type { RequestEntry, RequestLandmarks } from "./model.js"

/** The fields of a request that carries its landmark, or the refusal of a continues id that names no request. */
export type RequestLandmarkResult =
  | { readonly ok: true; readonly fields: { readonly continues?: string; readonly landmarks: RequestLandmarks } }
  | { readonly ok: false; readonly message: string }

/**
 * The fields of a request that carries the id of its own landmark into the context.
 *
 * The id lives with the request, so that the landmark of a request that continues it can name
 * it (SRQ-HRN-098). The landmark of the continued request is read from the record that holds
 * that request.
 *
 * A continues id that names no request is refused: a chain that leads to a request that does
 * not exist hides the mistake of the agent that named it.
 */
export async function requestLandmarkFields(
  continues: string | undefined,
  find: (id: string) => Promise<{ readonly requests: readonly RequestEntry[] } | undefined>,
): Promise<RequestLandmarkResult> {
  const id = continues?.trim()
  const ownLandmarks = { request: newMarkId() }
  if (id === undefined) {
    return { ok: true, fields: { landmarks: ownLandmarks } }
  }
  // An empty id names no request: the refusal says so instead of asking the store for it.
  const record = id === "" ? undefined : await find(id)
  const continued = record?.requests.find((entry) => entry.id === id)
  if (!continued) {
    const cause = id === "" ? "the continues id is empty" : `no request ${id} in the records this checkout can read`
    return {
      ok: false,
      message: [
        `ERROR: ${cause} - the reading is not recorded.`,
        "A continues id names the request that the new request continues.",
        "Name a request that is on record, or leave the continues field out.",
      ].join("\n"),
    }
  }
  // A record raised before the landmarks existed carries none: the id of the continued request
  // is kept, the landmark that it would name is left out.
  const landmark = continued.landmarks?.request
  return {
    ok: true,
    fields: {
      continues: id,
      landmarks: { ...ownLandmarks, ...(landmark === undefined ? {} : { continues: landmark }) },
    },
  }
}
