import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { handleRattorneyMcpRequest, MemoryStore, RequestContractEngine, WorkEngine, type RattorneyMcpDeps } from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

/**
 * What the reply to the developer has to contain, in the answers of the request tools (SRQ-RAT-209).
 *
 * Every case runs through the MCP server and through the command line: a program without hooks
 * gets the text through one of the two.
 */

const SESSION = "ses-reply-contents"
const REPLY = /Start your reply with this list/

interface Face {
  readonly name: string
  readonly read: (args: Record<string, unknown>) => Promise<string>
  readonly validate: (request: string, verdict: string) => Promise<string>
  readonly validateAll?: (requests: readonly string[]) => Promise<string>
  readonly ask: (request: string, question: string) => Promise<string>
}

/** The two ways an agent reaches the request tools, over one store. */
function facesOver(t: TestContext, store: MemoryStore, engine: RequestContractEngine): Face[] {
  const dir = mkdtempSync(join(tmpdir(), "rattorney-reply-contents-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { ...process.env, CMONIQ_WORK_FOCUS_STATE_DIR: dir, RATTORNEY_CONTRACT_PUBLISH: "off" }
  const deps: RattorneyMcpDeps = { engine, store, work: new WorkEngine(store, undefined, { env }), defaultSession: SESSION, env, warn: () => {} }
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const answer = await handleRattorneyMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { session: SESSION, ...args } } },
      deps,
    )
    return (answer?.result as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ?? ""
  }
  const cli = async (...args: string[]): Promise<string> =>
    parseMarkedJson((await runCliCapture(["request", ...args, "--session", SESSION], store)).out).message as string
  return [
    {
      name: "MCP",
      read: (args) => call("read_request", args),
      validate: (request, verdict) => call("validate_request", { request, verdict, evidence: "seen" }),
      validateAll: (requests) =>
        call("validate_request", { validations: requests.map((request) => ({ request, verdict: "completed", evidence: "seen" })) }),
      ask: (request, question) => call("clarify_request", { request, questions: [question] }),
    },
    {
      name: "command line",
      read: (args) => cli("reading", "--json", JSON.stringify(args)),
      validate: (request, verdict) => cli("validation", "--request", request, "--verdict", verdict, "--evidence", "seen"),
      ask: (request, question) => cli("clarify", "--request", request, "--question", question),
    },
  ]
}

/** Run one case through each face, with a session of its own. */
async function throughEachFace(
  t: TestContext,
  run: (face: Face, raise: (titles: string[], more?: Record<string, unknown>) => Promise<string[]>, engine: RequestContractEngine) => Promise<void>,
): Promise<void> {
  for (const index of [0, 1]) {
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const face = facesOver(t, store, engine)[index]!
    const raise = async (titles: string[], more: Record<string, unknown> = {}) => {
      await engine.recordPrompt({ session: SESSION, prompt: titles.join(" and ") })
      const answer = await face.read({
        ...more,
        requests: titles.map((title) => ({ title, "requested-action": `Long text of ${title}`, "expected-result": `${title} is done` })),
      })
      assert.doesNotMatch(answer, REPLY, `${face.name}: a reading with requests starts the work`)
      return (await engine.governingRecord(SESSION))!.requests.map(({ id }) => id)
    }
    await t.test(face.name, () => run(face, raise, engine))
  }
}

test("the reply contents come with the last missing validation of the message", async (t) => {
  await throughEachFace(t, async (face, raise) => {
    const ids = await raise(["First", "Second"])
    assert.doesNotMatch(await face.validate(ids[0]!, "completed"), REPLY, "one validation is missing")

    const answer = await face.validate(ids[1]!, "completed")
    assert.match(answer, REPLY)
    assert.match(answer, /- \*\*First\*\* · `completed`\n- \*\*Second\*\* · `completed`/)
    assert.doesNotMatch(answer, /Long text of|ACTION REQUIRED|Settled from earlier/)

    // Only the MCP tool takes several validations in one call.
    if (face.validateAll) {
      const batch = await face.validateAll(await raise(["Third", "Fourth"]))
      assert.match(batch, /- \*\*Third\*\* · `completed`\n- \*\*Fourth\*\* · `completed`/)
      assert.equal(batch.match(/Requests in this message/g)?.length, 1, "one call brings the text once")
    }
  })
})

test("a request that needs a judgement sets the closing state", async (t) => {
  await throughEachFace(t, async (face, raise) => {
    const ids = await raise(["First", "Second"])
    await face.validate(ids[0]!, "completed")
    const answer = await face.validate(ids[1]!, "judgement-needed")
    assert.match(answer, /- \*\*Second\*\* · `judgement needed`/)
    assert.match(answer, /once in the closing `tl;dr`, recommended first when one exists/)
    assert.doesNotMatch(answer, /doubt and lettered options/)
    assert.match(answer, /Close with `ACTION REQUIRED/)
  })
})

test("a blocking question brings the question and the closing state while other work is open", async (t) => {
  await throughEachFace(t, async (face, raise) => {
    const ids = await raise(["First", "Second"])
    const answer = await face.ask(ids[0]!, "Which timeout?")
    assert.match(answer, /- \*\*First\*\* · `needs clarification`\n- \*\*Second\*\* · `in progress`/)
    assert.match(answer, /Ask in the body \(put any lettered options once in the closing `tl;dr`, recommended first when one exists\):/)
    assert.match(answer, /- \*\*First:\*\* Which timeout\?/)
    assert.match(answer, /Close with `ACTION REQUIRED/)
  })
})

test("the requests of earlier messages that a decision settled are named with their decision", async (t) => {
  await throughEachFace(t, async (face, raise) => {
    const earlier = await raise(["Kept", "Dropped"])
    for (const id of earlier) await face.validate(id, "judgement-needed")
    const [next] = await raise(["Next"], {
      decisions: [{ request: earlier[0], kind: "accepted" }, { request: earlier[1], kind: "superseded" }],
    })
    assert.match(
      await face.validate(next!, "completed"),
      /\*Settled from earlier:\* \*\*Kept\*\* \(accepted\) · \*\*Dropped\*\* \(superseded\)/,
    )

    const [last] = await raise(["Last"])
    const answer = await face.validate(last!, "completed")
    assert.doesNotMatch(answer, /Kept|Dropped/, "a decision is named once, in the message it was taken in")
  })
})

test("a chat note names what it settled, and nothing else", async (t) => {
  await throughEachFace(t, async (face, raise, engine) => {
    const [earlier] = await raise(["Kept"])
    await face.validate(earlier!, "judgement-needed")
    await engine.recordPrompt({ session: SESSION, prompt: "Fine. What does it cost?" })
    const answer = await face.read({ chat: "a question about the cost", decisions: [{ request: earlier, kind: "accepted" }] })
    assert.match(answer, /\*Settled from earlier:\* \*\*Kept\*\* \(accepted\)/)
    assert.doesNotMatch(answer, REPLY)

    await engine.recordPrompt({ session: SESSION, prompt: "And the time?" })
    assert.doesNotMatch(await face.read({ chat: "a question about the time" }), /Settled from earlier/)
  })
})

test("a request without a title is counted, and what it asks for stays out of the answer", async (t) => {
  await throughEachFace(t, async (face, _raise, engine) => {
    const untitled = { "requested-action": "a private wish", "expected-result": "a private result" }
    const take = async (more: Record<string, unknown> = {}) => {
      await engine.recordPrompt({ session: SESSION, prompt: "a private wish" })
      await face.read({ ...more, requests: [untitled] })
      return (await engine.governingRecord(SESSION))!.requests[0]!.id
    }
    const first = await take()
    const answer = await face.validate(first, "judgement-needed")
    assert.match(answer, /- \*\*Request 1, name it in a few words\*\* · `judgement needed`/)

    const next = await take({ decisions: [{ request: first, kind: "accepted" }] })
    const later = await face.validate(next, "completed")
    assert.match(later, /\*\*an earlier request without a title\*\* \(accepted\)/)
    assert.doesNotMatch(answer + later, /private/)
  })
})

test("a refused validation and a validation of an earlier message bring no reply contents", async (t) => {
  await throughEachFace(t, async (face, raise) => {
    const [earlier] = await raise(["Earlier"])
    const [now] = await raise(["Now", "Later"])
    assert.doesNotMatch(await face.validate(earlier!, "completed"), REPLY)
    assert.doesNotMatch(await face.validate(now!, "nonsense"), REPLY)
  })
})

test("open request holds surface in reply contents and force ACTION REQUIRED until lifted (SRQ-RAT-209, SRQ-RAT-226)", async (t) => {
  await throughEachFace(t, async (face, _raise, engine) => {
    // 1. Governing message request with an open hold forces ACTION REQUIRED even when validated completed.
    await engine.recordPrompt({ session: SESSION, prompt: "Fix the import and show me the migration before running it." })
    await face.read({
      requests: [
        {
          title: "Fix importer and draft migration",
          "requested-action": "Update importer and draft migration SQL",
          "expected-result": "Importer fixed and migration SQL drafted for review",
          holds: ["run the migration"],
        },
      ],
    })
    const req1 = (await engine.governingRecord(SESSION))!.requests[0]!.id
    const answerWithHold = await face.validate(req1, "completed")
    assert.match(answerWithHold, /\*\*Open holds\*\*/)
    assert.match(answerWithHold, /- \*\*Fix importer and draft migration:\*\* `run the migration` \(held — awaits developer answer\)/)
    assert.match(answerWithHold, /Close with `ACTION REQUIRED — do not close yet` \(an open hold awaits the developer's answer: "run the migration"\)\./)

    // 2. Chat-only turn while earlier hold is still open also surfaces Open holds + ACTION REQUIRED.
    await engine.recordPrompt({ session: SESSION, prompt: "How long will the migration take?" })
    const chatAnswer = await face.read({ chat: "question about migration duration" })
    assert.match(chatAnswer, /\*\*Open holds\*\*/)
    assert.match(chatAnswer, /`run the migration`/)
    assert.match(chatAnswer, /Close with `ACTION REQUIRED — do not close yet`/)

    // 3. Even a default-backed judgement-needed request cannot emit SAFE TO CLOSE while an open hold is surfaced.
    await engine.recordPrompt({ session: SESSION, prompt: "Draft the docs too." })
    await face.read({
      requests: [
        {
          title: "Draft importer docs",
          "requested-action": "Write importer documentation",
          "expected-result": "Documentation draft is ready for review",
        },
      ],
    })
    const req2 = (await engine.governingRecord(SESSION))!.requests[0]!.id
    await engine.recordValidation({
      session: SESSION,
      requestId: req2,
      verdict: "judgement-needed",
      evidence: "draft written",
      onNoReply: { kind: "accepted", reason: "keep drafted docs as written", onSessionEnd: true },
    })
    // Re-trigger via face on a clarifying question or fresh default-backed request with open hold:
    await engine.recordPrompt({ session: SESSION, prompt: "Lift the migration hold now, run it." })
    const liftReading = await face.read({
      liftHolds: [{ request: req1, operation: "run the migration", answer: "Lift the migration hold now, run it." }],
      requests: [
        {
          title: "Run migration",
          "requested-action": "Execute the approved migration",
          "expected-result": "Migration completes cleanly",
        },
      ],
    })
    assert.match(liftReading, /Lifted hold\(s\): "run the migration"/)
    assert.doesNotMatch(liftReading, /Open hold\(s\):/)
    const req3 = (await engine.governingRecord(SESSION))!.requests[0]!.id
    const afterLift = await face.validate(req3, "completed")
    assert.doesNotMatch(afterLift, /\*\*Open holds\*\*/)
    assert.doesNotMatch(afterLift, /ACTION REQUIRED/)
  })
})
