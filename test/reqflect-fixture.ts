import { writeFileSync } from "node:fs"
import type { ReqflectHandler, ReqflectHandlerOptions } from "../src/reqflect-runtime.js"

/**
 * The double of reqflect for the tests of the pilot.
 *
 * The tests must not depend on the real reqflect: they run without a network, without a
 * workspace and without the records of Reqcoon. The double answers like reqflect answers
 * and writes down what it was asked, so that the test can prove that the host handed the
 * feedback over.
 */

/** The file the double writes the feedback into. */
export const FAKE_FEEDBACK_LOG_ENV = "RATTORNEY_FAKE_REQFLECT_FEEDBACK"

/** The file the double writes the arguments of the program into. */
export const FAKE_ARGS_LOG_ENV = "RATTORNEY_FAKE_REQFLECT_ARGS"

/**
 * The handler of the routes of reqflect, as a host loads it.
 *
 * The only route the host uses is the feedback: the double records the body of the
 * request and answers that the record was stored.
 */
export function createReqflectHandler(options?: ReqflectHandlerOptions): ReqflectHandler {
  return async (request) => {
    if (request.method !== "POST" || !request.path.endsWith("/feedback")) return undefined
    const log = process.env[FAKE_FEEDBACK_LOG_ENV]
    if (log) writeFileSync(log, request.body ?? "", "utf8")
    return {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ ok: true, outcome: "stored" }),
    }
  }
}

/**
 * The program of reqflect, as the command line calls it.
 *
 * The double writes the arguments it was given into a file, so that the test can prove
 * that the feedback was handed over to reqflect and not answered by rattorney.
 */
export function runFakeReqflectProgram(args: readonly string[]): number {
  const log = process.env[FAKE_ARGS_LOG_ENV]
  if (log) writeFileSync(log, JSON.stringify(args), "utf8")
  console.log("the feedback was handed over")
  return 0
}

// The file is the program of reqflect when it is run directly.
if (process.argv[1]?.endsWith("reqflect-fixture.js")) {
  process.exit(runFakeReqflectProgram(process.argv.slice(2)))
}
