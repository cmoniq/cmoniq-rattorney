import test from "node:test"
import assert from "node:assert/strict"
import {
  commandChangesSomething,
  extractWrittenPaths,
  isRattorneySelfCommand,
  toolChangesSomething,
} from "../src/core/write-detect.js"
import { REFUSED_REAL_WRITES, WRITE_DETECT_CORPUS } from "./write-detect-fixture.js"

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

test("redirections on -C commands and subshell groups are recorded in the shell directory while command writes use the command directory", () => {
  assert.deepEqual(written("git -C sub log > out.txt"), ["/home/dev/work/out.txt"])
  assert.deepEqual(written("git -C sub checkout -- file > out.txt"), ["/home/dev/work/out.txt", "/home/dev/work/sub/file"])
  assert.deepEqual(written("env -C sub ls > out.txt"), ["/home/dev/work/out.txt"])
  assert.deepEqual(written("env -C sub rm build > out.txt"), ["/home/dev/work/out.txt", "/home/dev/work/sub/build"])
  assert.deepEqual(written("make -C sub > out.txt"), ["/home/dev/work/out.txt"])
  assert.deepEqual(written("(cd sub && ls) > out.txt"), ["/home/dev/work/out.txt"])
  assert.deepEqual(written("(cd sub && echo hi > inner.txt) > outer.txt"), [
    "/home/dev/work/sub/inner.txt",
    "/home/dev/work/outer.txt",
  ])
  assert.deepEqual(written("(cd sub && rm build) > out.txt"), ["/home/dev/work/sub/build", "/home/dev/work/out.txt"])
  assert.deepEqual(written("(cd sub) > out.txt"), ["/home/dev/work/out.txt"])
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
  assert.equal(toolChangesSomething("update_focus", { focus: "Investigating bug" }), false)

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

test("a redirection names the file it writes and nothing else, and a mode is no file", () => {
  const cases: ReadonlyArray<readonly [command: string, files: readonly string[]]> = [
    ["echo a >> notes.md", ["/home/dev/work/notes.md"]],
    ["echo a>notes.md", ["/home/dev/work/notes.md"]],
    ["make 2> err.log", ["/home/dev/work/err.log"]],
    ["make > out.log 2>&1", ["/home/dev/work/out.log"]],
    ["ls missing 2>/dev/null", []],
    ["cp a.txt /srv/b.txt 2>/dev/null", ["/srv/b.txt"]],
    ["cp a.txt /srv/b.txt > log.txt", ["/home/dev/work/log.txt", "/srv/b.txt"]],
    ["mv /srv/a /srv/b 2>/dev/null || true", ["/srv/a", "/srv/b"]],
    ["mkdir -p /srv/x >/dev/null 2>&1", ["/srv/x"]],
    ["cat x | tee -a /srv/a > /dev/null", ["/srv/a"]],
    ["sed -i s/a/b/ /srv/a.txt 2>/dev/null", ["/srv/a.txt"]],
    ["chmod +x /srv/run.sh", ["/srv/run.sh"]],
    ["grep -nE '2>|>>|/dev/null' src/a.ts", []],
    ["grep -rn '>' src > /srv/hits.txt", ["/srv/hits.txt"]],
    ["diff <(ls a) <(ls b) > /srv/diff.txt", ["/srv/diff.txt"]],
    ['OUT=/srv/out.txt; echo a >> "$OUT"', ["/srv/out.txt"]],
  ]
  for (const [command, files] of cases) assert.deepEqual(written(command), files, command)
})

test("a path that the output of a command decides names no file, and a write in a substitution names its own", () => {
  const cases: ReadonlyArray<readonly [command: string, files: readonly string[]]> = [
    ["cd $(git rev-parse --show-toplevel) && rm build", ["build"]],
    ['git -C "$(cat where)" checkout -- file', ["file"]],
    ['git -C "$DIR" checkout -- file', ["file"]],
    ["W=$(mktemp -d); touch $W/a b", ["/home/dev/work/b"]],
    ['rm "$(cat list)"', []],
    ["echo $(cd sub; touch y) && touch z", ["/home/dev/work/sub/y", "/home/dev/work/z"]],
    ["cd sub && cat <<E\n$(touch y)\nE", ["/home/dev/work/sub/y"]],
    ["sed -n \"$(grep -n 'a(\"b' c | cut -d: -f1),3p\" c; cat > d <<'E'\nx > y\nE", ["/home/dev/work/d"]],
  ]
  for (const [command, files] of cases) assert.deepEqual(written(command), files, command)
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

test("wsl bash -ic / -lc unwraps read-only inner commands while keeping mutating commands and unsafe flags blocked", () => {
  const reads = [
    "wsl bash -ic 'git log --oneline -5'",
    "wsl bash -lc 'git diff --stat'",
    "wsl bash -ic 'cd /home/hmg70_simon/simon-workbench && git log -n 5'",
    "wsl bash -lc 'cd /home/hmg70_simon/simon-workbench && git diff HEAD~1'",
    "wsl bash -ic 'journalctl --user -u wotter.service -n 20 --no-pager'",
    'wsl.exe -d Ubuntu -- bash -ic "cd /repo && git status --short"',
    "cd /tmp && wsl bash -ic 'git log -n 3' | head -3",
    "Set-Location C:\\Users\\dev\\repo && wsl bash -lc 'cd /home/dev/repo && git diff'",
  ]
  for (const cmd of reads) {
    assert.equal(commandChangesSomething(cmd), false, `expected read: ${cmd}`)
    assert.equal(toolChangesSomething("run_command", { CommandLine: cmd }), false, `expected read tool: ${cmd}`)
  }

  const writes = [
    "wsl bash -ic 'rm -rf /tmp/x'",
    "wsl bash -ic 'cd /repo && rm build'",
    "wsl bash -ic 'git commit -m test'",
    "wsl bash -lc 'cd /repo && git commit --amend --no-edit'",
    "wsl bash -ic 'echo hi > out.txt'",
    "wsl bash -ic 'git log >> log.txt'",
    "wsl bash -ic 'git log' > out.txt",
    "wsl bash -ic 'git log && echo $(touch x)'",
    "wsl bash -ic 'git status' && rm x",
    'wsl bash -ic "git log $REV"',
    "wsl bash --rcfile /tmp/evil.sh -ic 'git log'",
    "wsl --shutdown",
    "wsl bash -ic 'git log' extra_arg",
    "wsl",
  ]
  for (const cmd of writes) {
    assert.equal(commandChangesSomething(cmd), true, `expected write: ${cmd}`)
    assert.equal(toolChangesSomething("run_command", { CommandLine: cmd }), true, `expected write tool: ${cmd}`)
  }
})

test("TST-RAT-002: labelled write-detect corpus, real-world refusals, and revision filters match expected polarity", () => {
  assert.ok(WRITE_DETECT_CORPUS.length >= 40, `${WRITE_DETECT_CORPUS.length} commands`)
  for (const { command, expect } of WRITE_DETECT_CORPUS) {
    assert.equal(commandChangesSomething(command), expect === "write", command)
  }
  const corpus = WRITE_DETECT_CORPUS.map((entry) => entry.command)
  for (const command of REFUSED_REAL_WRITES) {
    assert.ok(corpus.includes(command), command)
    assert.equal(commandChangesSomething(command), true, command)
  }
  for (const command of [
    "git branch --no-merged main --sort=-committerdate --format='%(refname:short) %(subject)'",
    "git branch --contains HEAD",
    "rattorney config show --json",
  ]) {
    assert.equal(commandChangesSomething(command), false, command)
  }
  for (const command of [
    "git branch topic",
    "git branch -r -d origin/topic",
    "git branch --move old new",
    "git branch --no-merged main && git branch topic",
    "rattorney config set store.backend local",
  ]) {
    assert.equal(commandChangesSomething(command), true, command)
  }
})

test("TST-RAT-002: read-only CLI inspection (journalctl, systemctl, tracehound, rizzstructions, substitutions) vs mutating forms", () => {
  const reads = [
    'journalctl --user -u taskybara --since "2026-12-21 01:30" --no-pager -o short-iso | grep -v -i -E "gateway serves" | uniq -c -f3 | tail -14 | cut -c1-230',
    'ps -eo etime,args | grep -E "opencode run" | grep -v grep | cut -c1-150; echo "count: $(ps -eo args | grep -E \'opencode run\' | grep -v grep | wc -l)"',
    "rattorney request status --session ses_example 2>&1 | grep -E '\"id\"|\"state\"' | paste - - - | head -20",
    "journalctl --user -u taskybara -n 50 --no-pager",
    "systemctl --user status taskybara --no-pager -n 20",
    "systemctl --user is-active taskybara",
    "systemctl --user list-timers",
    "echo `date`",
    "echo $(basename $(pwd))",
    'echo "the head is $(git rev-parse HEAD)"',
    "tracehound summary --json",
    "tracehound problems --since 24h --json",
    "tracehound session 4ce23e5d --siblings --json",
    "tracehound check-skill",
    "tracehound --help",
    "rizzstructions onboard /workspace",
    "rizzstructions onboard /workspace --json",
    "rizzstructions validate --config /tmp/playbook --json",
    "rizzstructions doctor --json",
    "rizzstructions packs --json",
    "rizzstructions trace --tail 20",
    "rizzstructions version",
    "rizzstructions help",
    "rizzstructions --help",
    "rizzstructions targets list --json",
    "rizzstructions targets test --path src/index.ts --json",
    "rizzstructions targets describe preact --json",
    "rizzstructions skill list --json",
    "rizzstructions domain list --json",
    "rizzstructions reminder list --json",
    "rizzstructions rizzplays show rattorney --json",
    "git apply --stat model.patch",
    "git apply --numstat model.patch",
    "git apply --summary model.patch",
    "git apply --check model.patch",
    "ide-adapter doctor --json",
    "ide-adapter tools status --ide claude-code --json",
    "ide-adapter mcp status --ide claude-code --json",
    "ide-adapter hooks status --json",
    "ide-adapter --version",
    "tsc --version",
    "npx --version",
    "npx tsc --version",
    "npx --no-install tsc --version",
  ]
  const writes = [
    "tracehound install-skill",
    "tracehound remove-skill",
    "tracehound uninstall",
    "tracehound unknown-verb",
    "git apply model.patch",
    "git apply --stat --apply model.patch",
    "ide-adapter",
    "ide-adapter mcp sync --ide claude-code",
    "ide-adapter hooks install --ide claude-code",
    "ide-adapter tools register foo",
    "ide-adapter unknown-verb",
    "tsc",
    "tsc -p tsconfig.json",
    "npx tsc",
    "npx -y tsc --version",
    "npx unknown-remote-pkg --version",
    "npx tsc --version --outDir dist",
    "rizzstructions",
    "rizzstructions init --yes",
    "rizzstructions update --json",
    "rizzstructions uninstall",
    "rizzstructions adopt rattorney",
    "rizzstructions unadopt rattorney",
    "rizzstructions focus --session s1 --abilities a",
    "rizzstructions targets set preact --stdin",
    "rizzstructions targets remove preact",
    "rizzstructions skill set preact-workflow --stdin",
    "rizzstructions skill remove preact-workflow",
    "rizzstructions domain enable testing-and-reliability",
    "rizzstructions reminder set r1 --stdin",
    "rizzstructions rizzplays list --json",
    "rizzstructions ide mcp wire",
    "rizzstructions unknown-verb",
    "journalctl --vacuum-time=2d",
    "journalctl --user --rotate",
    "systemctl --user restart taskybara",
    "systemctl stop taskybara",
    "echo $(rm -rf build)",
    "echo `touch marker`",
    'echo "$(cat a > b)"',
    "h=$(mktemp -d)",
    "$(echo rm) -rf build",
    "echo $(ps -eo args",
    "cat $(ls) > out.txt",
  ]
  for (const command of reads) assert.equal(commandChangesSomething(command), false, command)
  for (const command of writes) assert.equal(commandChangesSomething(command), true, command)
})

test("TST-RAT-002: a backtick or a dollar behind a backslash is text, and the command around it is judged", () => {
  const reads = [
    'grep -rn "\\`use\\`" docs',
    'echo "\\$(date)"',
    "echo \\`date\\`",
    'echo "\\`x\\` $(git rev-parse HEAD)"',
  ]
  const writes = [
    'git commit -m "use \\`x\\`"',
    'echo "\\`x\\`" > out.txt',
    'echo "\\`x\\`"; rm x',
    'echo "\\`x\\` $(rm -rf build)"',
    'bash -c "echo \\$(rm x)"',
    'echo "$(echo "\\`"; rm x)"',
  ]
  for (const command of reads) assert.equal(commandChangesSomething(command), false, command)
  for (const command of writes) assert.equal(commandChangesSomething(command), true, command)
})

test("TST-RAT-002: every mix of quotes, backslashes and substitutions gets a verdict", () => {
  const signs = ["`", "\\", '"', "'", "$(", ")", " ", "a"]
  let endings = [""]
  for (let length = 1; length <= 5; length++) {
    endings = endings.flatMap((ending) => signs.map((sign) => ending + sign))
    for (const ending of endings) assert.equal(typeof commandChangesSomething(`echo ${ending}`), "boolean", ending)
  }
})
