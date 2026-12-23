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
  assert.equal(toolChangesSomething("update_steps", { steps: [{ title: "Inspect", status: "in_progress" }] }), false)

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

test("closed heredocs ignore body comparison operators in extractWrittenPaths while keeping header redirects", () => {
  const pyReadOnly = [
    "python3 - <<'EOF'",
    "for n in [1, 2, 5]:",
    "    if n > 0 and n >= 4:",
    "        if n > dist_m:",
    "            print(n)",
    "EOF",
  ].join("\n")
  // python3 stays classified as a write, but its heredoc body must not emit ghost paths like 0, =, or dist_m.
  assert.equal(commandChangesSomething(pyReadOnly), true)
  assert.deepEqual(written(pyReadOnly), [])

  const catWithRedirect = [
    "cd sub && cat <<'EOF' > out.txt",
    "if x > 0:",
    "EOF",
  ].join("\n")
  assert.equal(commandChangesSomething(catWithRedirect), true)
  assert.deepEqual(written(catWithRedirect), ["/home/dev/work/sub/out.txt"])

  const readOnlyHeredocPipe = [
    "cat <<'EOF' | grep foo",
    "foo > bar",
    "EOF",
  ].join("\n")
  assert.equal(commandChangesSomething(readOnlyHeredocPipe), false)
  assert.deepEqual(written(readOnlyHeredocPipe), [])

  const unquotedHeredocSubst = [
    "cat <<EOF | grep foo",
    "$(rm -rf /tmp/x)",
    "EOF",
  ].join("\n")
  assert.equal(commandChangesSomething(unquotedHeredocSubst), true)
})

test("awk allows relational comparisons and regex alternation while blocking redirections, pipes, system(), and opaque flags", () => {
  const reads = [
    "awk 'NF > 2 { print $1 }' data.txt",
    "awk '$1 >= 10 && NR > 1 { print $2 }' data.txt",
    "awk '{ if ($3 > 0) print $1; else if ($3 > -5) print $2 }' data.txt",
    'awk \'{ print ($1 > 0 ? "pos" : "neg") }\' data.txt',
    'awk \'{ printf("%d\\n", $1 > 5) }\' data.txt',
    "awk '/foo|bar/ { print $0 }' data.txt",
    "awk '$1 ~ /a>b|c/ { print $1 }' data.txt",
    "awk '($1 / 2) > 5 { print $1 }' data.txt",
    "awk 'NR == 1 || NR > 10 { print }' data.txt",
    'awk \'{ print "a > b" }\' data.txt',
    "awk -F: -v sep='>' '$3 > 1000 { print $1 }' /etc/passwd",
  ]
  for (const cmd of reads) {
    assert.equal(commandChangesSomething(cmd), false, `expected read: ${cmd}`)
  }

  const writes = [
    'awk \'{ print $1 > "out.txt" }\' data.txt',
    'awk \'{ printf("%s\\n", $1) > "out.txt" }\' data.txt',
    'awk \'{ print ($1 > 0) > "out.txt" }\' data.txt',
    'awk \'{ print $1 >> "out.txt" }\' data.txt',
    'awk \'{ print $1 | "sh" }\' data.txt',
    'awk \'BEGIN { "rm -rf /" | getline; print }\'',
    'awk \'{ print $1 |& "cat" }\' data.txt',
    'awk \'BEGIN { system("touch x") }\'',
    "awk -i inplace '{ print }' data.txt",
    "awk -f script.awk data.txt",
    "awk -f - <<'EOF'\nBEGIN { system(\"touch x\") }\nEOF",
    'awk -e \'{ print $1 > "out.txt" }\' data.txt',
    'awk \'{ print "unclosed }\' data.txt',
  ]
  for (const cmd of writes) {
    assert.equal(commandChangesSomething(cmd), true, `expected write: ${cmd}`)
  }
})

test("read-only inspection forms of base64, ssh-keygen, openssl, git, sort, and sed are distinguished from writes", () => {
  const reads = [
    "base64 -d encoded.txt",
    "printf '%s\\n' hello",
    "test -f README.md",
    "[ -d src ]",
    "git for-each-ref --format='%(refname:short)' refs/heads/",
    "git show-ref --heads",
    "git ls-tree HEAD src/",
    "git range-diff origin/main...HEAD",
    "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
    "ssh-keygen -l -E sha256 -f key.pub",
    "ssh-keygen -y -f id_ed25519",
    "ssh-keygen -F github.com",
    "openssl x509 -in cert.pem -noout -dates -subject",
    "openssl dgst -sha256 file.bin",
    "openssl version",
    "sort -u names.txt",
  ]
  for (const cmd of reads) {
    assert.equal(commandChangesSomething(cmd), false, `expected read: ${cmd}`)
  }

  const writes = [
    "ssh-keygen",
    "ssh-keygen -t ed25519 -f /tmp/new_key",
    "ssh-keygen -R example.com",
    "ssh-keygen -H",
    "ssh-keygen -p -f id_ed25519",
    "ssh-keygen -l -R example.com",
    "openssl genrsa 2048",
    "openssl x509 -in cert.pem -out copy.pem",
    "openssl dgst -sha256 -out sig.bin file.bin",
    "sort -o sorted.txt names.txt",
    "sort --output=sorted.txt names.txt",
    "sed -f script.sed input.txt",
  ]
  for (const cmd of writes) {
    assert.equal(commandChangesSomething(cmd), true, `expected write: ${cmd}`)
  }
})

test("PowerShell Set-Location is read-only unless paired with a write or redirection", () => {
  assert.equal(commandChangesSomething("Set-Location C:\\Users\\dev\\other-repo && git status"), false)
  assert.equal(commandChangesSomething("set-location -LiteralPath 'C:\\Users\\dev\\other-repo' && pwd"), false)
  assert.equal(commandChangesSomething("Set-Location C:\\Users\\dev\\other-repo && rm a.txt"), true)
  assert.equal(commandChangesSomething("Set-Location C:\\Users\\dev\\other-repo > out.txt"), true)
})
