import assert from "node:assert/strict"
import {
  createHash,
} from "node:crypto"
import { join } from "node:path"
import {
  MemoryStore,
  runCli,
} from "../src/index.js"
import { captureStreams } from "./cli-capture.js"
export const BODY = `---
title: "The rule that was learned"
date: 2026-11-28
tags: [rule, harness]
---

# The rule that was learned

**Tags:** \`rule, harness\`

## Connection

The harness reads its own config at startup.

## The rule

A change that reaches the running service is a change that was **verified** in the running
service - not in a build directory.
`
/** The hash of a text - the proof that a body was not rewritten on the way into the store. Proves TST-RAT-003, TST-RAT-016, TST-RAT-085, TST-RAT-086 — the system requirements whose proof this suite carries. */
export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex")
}
/** The output of the CLI while the command runs. */
export async function captureCli(argv: string[], store: MemoryStore): Promise<string> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    assert.equal(code, 0, `the command failed: ${capture.stdout.join("")}${capture.stderr.join("")}`)
  } finally {
    capture.restore()
  }
  return capture.stdout.join("")
}
