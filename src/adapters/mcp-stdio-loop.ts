import type { McpSelfReloadController } from "./mcp-self-reload.js"

/** Options for the lossless newline-delimited JSON-RPC stdio loop. */
export interface StdioJsonRpcLoopOptions {
  readonly input: NodeJS.ReadableStream
  readonly output: NodeJS.WritableStream
  readonly onLine: (line: string) => Promise<void>
  readonly reload?: McpSelfReloadController
}

/** Wait until all pending bytes written to a real Node writable stream have flushed. */
async function flushWritable(output: NodeJS.WritableStream): Promise<void> {
  const stream = output as NodeJS.WritableStream & {
    once?: (event: string, listener: () => void) => unknown
  }
  if (typeof stream.once !== "function") return
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    try {
      output.write("", finish)
    } catch {
      finish()
    }
  })
}

/**
 * Run a lossless newline-delimited JSON-RPC loop over stdio with safe self-reload points.
 *
 * Unlike `node:readline`, this reader pauses `input` immediately upon receiving a chunk and
 * only permits `process.execve` when no call is in flight, no parsed line or partial fragment
 * remains in JS memory, `input.readableLength` is zero, and `output` is flushed.
 */
export async function runStdioJsonRpcLoop(options: StdioJsonRpcLoopOptions): Promise<void> {
  const { input, output, onLine, reload } = options
  const queue: string[] = []
  let remainder = ""
  let ended = false
  let draining = false
  let pendingWatchCheck = false
  let inFlight = 0
  let resolveDone!: () => void
  let rejectDone!: (err: unknown) => void

  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const hasBufferedInput = (): boolean => {
    if (queue.length > 0 || remainder.length > 0) return true
    const readable = input as NodeJS.ReadableStream & { readonly readableLength?: number }
    return typeof readable.readableLength === "number" && readable.readableLength > 0
  }

  const finishIfDone = (): void => {
    if (!ended || draining || queue.length > 0) return
    reload?.close()
    resolveDone()
  }

  const maybeSwap = async (): Promise<boolean> => {
    if (!reload || ended || inFlight > 0 || hasBufferedInput()) return false
    if (!reload.hasNewBuild()) return false
    input.pause()
    await flushWritable(output)
    if (ended || inFlight > 0 || hasBufferedInput()) {
      input.resume()
      return false
    }
    const swapped = reload.execReplace()
    if (!swapped) input.resume()
    return swapped
  }

  const drain = async (): Promise<void> => {
    if (draining) return
    draining = true
    try {
      while (queue.length > 0) {
        const rawLine = queue.shift()!
        inFlight += 1
        try {
          await onLine(rawLine)
        } finally {
          inFlight -= 1
        }
      }
      if (ended && remainder.length > 0) {
        const trailing = remainder
        remainder = ""
        inFlight += 1
        try {
          await onLine(trailing)
        } finally {
          inFlight -= 1
        }
      }
      if (!ended) {
        const swapped = await maybeSwap()
        if (!swapped && !ended) {
          input.resume()
        }
      }
    } catch (err) {
      reload?.close()
      rejectDone(err)
      return
    } finally {
      draining = false
      if (queue.length > 0 || (ended && remainder.length > 0)) {
        void drain()
      } else if (pendingWatchCheck && !ended && !hasBufferedInput()) {
        pendingWatchCheck = false
        void maybeSwap()
      } else {
        finishIfDone()
      }
    }
  }

  input.setEncoding?.("utf8")

  input.on("data", (chunk: string | Buffer) => {
    input.pause()
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
    const combined = remainder + text
    const parts = combined.split("\n")
    remainder = parts.pop() ?? ""
    for (const part of parts) {
      queue.push(part.endsWith("\r") ? part.slice(0, -1) : part)
    }
    void drain()
  })

  input.on("end", () => {
    ended = true
    if (remainder.length > 0 && !draining) {
      void drain()
    } else {
      finishIfDone()
    }
  })

  input.on("error", (err) => {
    reload?.close()
    rejectDone(err)
  })

  reload?.startWatch(() => {
    if (ended) return
    if (draining || inFlight > 0 || hasBufferedInput()) {
      pendingWatchCheck = true
      return
    }
    void maybeSwap()
  })

  input.resume()
  await done
}
