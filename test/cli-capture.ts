/**
 * The capture of what the command line writes.
 *
 * The command line writes its results to stdout and its refusals to stderr through the logger
 * of the family, and the logger writes to the streams themselves - a capture that hooks
 * `console.log` and `console.error` sees nothing.
 */

/** The two streams of the process, hooked for the time of a capture. */
export interface StreamCapture {
	/** Everything that was written to stdout, in the order it was written. */
	readonly stdout: string[]
	/** Everything that was written to stderr, in the order it was written. */
	readonly stderr: string[]
	/** Puts the streams back the way they were. */
	restore(): void
}

/**
 * Hooks the two streams of the process and collects what is written to them.
 *
 * The write functions are replaced, not the streams: the logger of the family looks the write
 * function up when it writes, so a run that is captured after the logger was created is
 * captured as well.
 */
export function captureStreams(): StreamCapture {
	const stdout: string[] = []
	const stderr: string[] = []
	const originalStdout = process.stdout.write
	const originalStderr = process.stderr.write
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
		return true
	}) as typeof process.stdout.write
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
		return true
	}) as typeof process.stderr.write
	return {
		stdout,
		stderr,
		restore() {
			process.stdout.write = originalStdout
			process.stderr.write = originalStderr
		},
	}
}
