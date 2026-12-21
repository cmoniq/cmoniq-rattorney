import test from "node:test"
import assert from "node:assert/strict"
import {
  commandChangesSomething,
  extractWrittenPaths,
  isRattorneySelfCommand,
  toolChangesSomething,
} from "../src/core/write-detect.js"

/** The directory the session works in.
 * Proves TST-RAT-002, TST-RAT-072 — the system requirements whose proof this suite carries.
 */
const CWD = "/home/dev/work"

/** The paths a shell command writes, as the record of the session holds them. */
function written(command: string): string[] {
  return extractWrittenPaths("shell", { command }, CWD)
}

test("a delete in the directory of the session names the file of the session", () => {
  assert.deepEqual(written("rm build"), ["/home/dev/work/build"])
})

test("a delete after a change of directory names the file of that directory", () => {
  assert.deepEqual(written("cd sub && rm build"), ["/home/dev/work/sub/build"])
})

test("a delete after a change of directory at the end of a line names that file", () => {
  assert.deepEqual(written("cd sub; rm build"), ["/home/dev/work/sub/build"])
})

test("a delete in a group names the file of the group", () => {
  assert.deepEqual(written("(cd sub && rm build)"), ["/home/dev/work/sub/build"])
})

test("a delete after a change back names the file of the session", () => {
  assert.deepEqual(written("cd sub && cd .. && rm build"), ["/home/dev/work/build"])
})

test("a delete with a directory the command names for itself names the file of that directory", () => {
  assert.deepEqual(written("env -C sub rm build"), ["/home/dev/work/sub/build"])
})

test("a checkout in a directory of its own names the file of that directory", () => {
  assert.deepEqual(written("git -C sub checkout -- file"), ["/home/dev/work/sub/file"])
})

test("a redirection names the file of the directory of the command", () => {
  assert.deepEqual(written("cd sub && echo hi > out.txt"), ["/home/dev/work/sub/out.txt"])
})

test("a delete in a directory the command does not say keeps the name of the command", () => {
  assert.deepEqual(written("cd $DIR && rm build"), ["build"])
})

test("a delete without the directory of the session keeps the name of the command", () => {
  assert.deepEqual(extractWrittenPaths("shell", { command: "rm build" }), ["build"])
})

test("a write of a file tool keeps the name of the tool", () => {
  assert.deepEqual(extractWrittenPaths("write", { filePath: "docs/readme.md" }), ["docs/readme.md"])
})

test("Claude Code PascalCase and Antigravity tools are classified and extract paths", () => {
  assert.equal(toolChangesSomething("Write", { file_path: "src/a.ts" }), true)
  assert.equal(toolChangesSomething("Edit", { file_path: "src/a.ts" }), true)
  assert.equal(toolChangesSomething("MultiEdit", { file_path: "src/a.ts" }), true)
  assert.equal(toolChangesSomething("NotebookEdit", { notebook_path: "nb.ipynb" }), true)
  assert.equal(toolChangesSomething("Bash", { command: "rm build" }), true)
  assert.equal(toolChangesSomething("Bash", { command: "git status" }), false)
  assert.equal(toolChangesSomething("Read", { file_path: "src/a.ts" }), false)

  assert.equal(toolChangesSomething("run_command", { CommandLine: "rm build" }), true)
  assert.equal(toolChangesSomething("run_command", { CommandLine: "git status" }), false)
  assert.equal(toolChangesSomething("write_file", { Path: "/repo/src/a.ts" }), true)
  assert.equal(toolChangesSomething("edit_file", { Path: "/repo/src/a.ts" }), true)
  assert.equal(toolChangesSomething("read_file", { Path: "/repo/src/a.ts" }), false)

  assert.deepEqual(extractWrittenPaths("write_file", { Path: "/repo/src/a.ts" }), ["/repo/src/a.ts"])
  assert.deepEqual(extractWrittenPaths("write_to_file", { TargetFile: "/repo/src/b.ts" }), ["/repo/src/b.ts"])
  assert.deepEqual(extractWrittenPaths("run_command", { CommandLine: "rm build" }, CWD), ["/home/dev/work/build"])
  assert.deepEqual(extractWrittenPaths("Bash", { command: "rm build" }, CWD), ["/home/dev/work/build"])
  assert.deepEqual(extractWrittenPaths("Read", { file_path: "src/a.ts" }), [])
})

test("allows true/false fallbacks and closed heredocs in rattorney self-commands while failing closed on smuggling", () => {
  assert.equal(commandChangesSomething("rattorney --help 2>&1 || true"), false)
  assert.equal(commandChangesSomething("rattorney request status --session s1 2>&1 || true"), false)
  assert.equal(commandChangesSomething("grep foo bar || true"), false)
  assert.equal(commandChangesSomething("rm build || true"), true)
  assert.equal(isRattorneySelfCommand("true"), false)
  assert.equal(isRattorneySelfCommand("rattorney request status --session s1 2>&1 || true"), true)

  const quotedHeredoc = [
    "rattorney request reading --session s1 --stdin <<'EOF'",
    '{"facts":"a -> b","chat":"literal $(not-executed)"}',
    "EOF",
  ].join("\n")
  assert.equal(isRattorneySelfCommand(quotedHeredoc), true)
  assert.equal(commandChangesSomething(quotedHeredoc), false)

  const unquotedWithSubst = [
    "rattorney request reading --session s1 --stdin <<EOF",
    '{"chat":"$(rm -rf /)"}',
    "EOF",
  ].join("\n")
  assert.equal(isRattorneySelfCommand(unquotedWithSubst), false)
  assert.equal(commandChangesSomething(unquotedWithSubst), true)

  const smuggledAfter = [
    "rattorney request reading --session s1 --stdin <<'EOF'",
    '{"chat":"ok"}',
    "EOF",
    "rm -rf /tmp/x",
  ].join("\n")
  assert.equal(isRattorneySelfCommand(smuggledAfter), false)
  assert.equal(commandChangesSomething(smuggledAfter), true)

  const smuggledSameLine = [
    "rattorney request reading --session s1 --stdin <<'EOF'; rm -rf /tmp/x",
    '{"chat":"ok"}',
    "EOF",
  ].join("\n")
  assert.equal(isRattorneySelfCommand(smuggledSameLine), false)
  assert.equal(commandChangesSomething(smuggledSameLine), true)

  const redirectedHeader = [
    "rattorney request reading --session s1 --stdin <<'EOF' > /tmp/out",
    '{"chat":"ok"}',
    "EOF",
  ].join("\n")
  assert.equal(isRattorneySelfCommand(redirectedHeader), false)
  assert.equal(commandChangesSomething(redirectedHeader), true)

  const unclosed = [
    "rattorney request reading --session s1 --stdin <<'EOF'",
    '{"chat":"ok"}',
  ].join("\n")
  assert.equal(isRattorneySelfCommand(unclosed), false)
  assert.equal(commandChangesSomething(unclosed), true)
})
