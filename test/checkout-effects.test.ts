import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { checkoutGuardVerdict, findPrimaryCheckoutWrite } from "../src/core/checkout-guard.js"
import { pythonOnlyReads } from "../src/core/python-reads.js"

/**
 * SRQ-RAT-075: the checkout guard judges a command by the places it writes to.
 *
 * The commands of the first list are shortened forms of commands the guard refused in real
 * sessions between 2026-12-20 and 2026-12-22 although they left the checkout alone.
 */
const PRIMARY = "/repo/primary"
const WORKTREE = "/repo/worktree"

function findWrite(command: string, cwd = PRIMARY, primaryBranch?: string) {
  return findPrimaryCheckoutWrite({
    tool: "bash",
    input: { command },
    cwd,
    primaryRoot: PRIMARY,
    linkDirs: ["shared"],
    safeCommands: ["wotter"],
    primaryBranch,
    rawWrittenPaths: [],
  })
}

const HARMLESS = [
  // The grammar of the shell is no program.
  'for d in */; do d=${d%/}; n=$(git ls-files "$d" | grep -cE "[.]ts$"); printf "%s %s\\n" "$d" "$n"; done',
  'for w in a b; do if [ -d "$w" ]; then echo "$w"; else continue; fi; done | sort',
  "while read -r line; do echo \"$line\"; done < list.txt",
  "[[ -f a ]] && { cat a; } || exit 1",
  "# a comment\nls",
  // Processes and waiting touch no file.
  'kill -TERM 12 34; sleep 3; for p in 12 34; do ps -p $p >/dev/null && echo "$p runs"; done; wait',
  'pgrep -af "opencode run" | cut -c1-120',
  // The web, read to the output.
  'for p in a b; do curl -s -m 20 "https://example.com/$p" | tr "\\n" " " | cut -c1-120; echo " <- $p"; done',
  'curl -s -o /dev/null -w "%{http_code}\\n" http://127.0.0.1:4180/',
  "curl -sLo /tmp/page.html https://example.com",
  // Variables that the command sets itself.
  "S=/tmp/x; mkdir -p $S/scripts; chmod +x $S/scripts/a.sh; echo hi > \"$S/scripts/b\"",
  'S=/tmp/x; K=$(mktemp -d -p "$S"); mkdir -p "$K/work"; cd "$K/work" && node build.mjs',
  "d=$(mktemp -d); cd $d && npm init -y",
  "O=/tmp/x/verify; mkdir -p $O\n( cd /repo/worktree && npm test > $O/log 2>&1; echo \"exit=$?\" >> $O/log )",
  `W=${WORKTREE}; cd $W && \\\n  npm run build`,
  "cp src/a.ts ~/copy.ts",
  "for i in 1 2; do touch /tmp/x/file-$i; done",
  "cat > /tmp/x/note.md <<'EOF'\nrm -rf src > README.md\nEOF",
  // Commands that ask.
  "grep -rln foo src | xargs grep -n bar | head",
  "npm ls -g --depth=0 2>/dev/null | grep cmoniq",
  "git fetch -q origin main 2>&1 | tail -2; git log --oneline -4 main",
  "git clean -n -- docs",
  "timeout 90 wotter update opencode --json 2>&1 | head",
  "cat a.json | python3 -c \"\nimport json,sys\nd=json.load(sys.stdin)\nprint(d.get('tools'))\n\"",
  "python3 -I - <<'EOF'\nimport json,re\nprint(json.loads(open('/tmp/t.txt').read()))\nEOF",
  "touch shared/draft.md",
  'f(){ grep -v "a\\|b"; }; git log | f | head',
  "diff <(git show main:a) <(sort b)",
  'IFS=: read a b <<< "$f"; echo "$a"',
  // A quote behind a backslash does not close the text.
  'grep -n "a \\"> b\\" c" file | head',
]

const WRITING = [
  "for f in *.ts; do rm \"$f\"; done",
  "if true; then touch a; fi",
  "for d in a b; do echo x; done > out.txt",
  "npm run build > /tmp/log 2>&1",
  "node -e 'console.log(1)'",
  "echo $(touch a)",
  "x=`rm a`",
  "curl -O https://example.com/a.tgz",
  "curl -sLo page.html https://example.com",
  "curl -K settings https://example.com",
  "find . -name x | xargs rm",
  "xargs -n 1 touch < list.txt",
  "chmod +x run.sh",
  "sed -i s/a/b/ one.ts /tmp/two.ts",
  "git fetch origin main:main",
  "git clean -fd",
  "npm install",
  "cd /tmp && rm /repo/primary/a",
  "cd \"$UNKNOWN\" && npm test",
  "rm -rf \"$UNKNOWN/a\"",
  "rm -rf /repo/$NAME",
  "rm -rf /tmp/$NAME/../../repo/primary",
  "D=/tmp/x; D=/repo/primary; rm $D/a",
  "D=/repo/primary; true && D=/tmp/x; rm $D/a",
  "S=/tmp/x node build.mjs",
  "read D; rm $D/a",
  "S=/tmp/x; read S < cfg; rm $S/a",
  "run() { npm test; }; run",
  "diff <(node a.mjs) b",
  "f() { touch a; }; f",
  "f() { \"$1\" build; }; f npm",
  "cd /tmp/x; f() { rm a; }; cd /repo/primary; f",
  "cat <<< x > a",
  "cat > a.md <<'EOF'\ntext\nEOF",
  "cat <<EOF > /tmp/x\n$(rm a)\nEOF",
  "cat > a.md <<'EOF'\nnever closed",
  "# don't\nrm a\n# isn't",
  "eval 'rm a'",
  "python3 build.py",
  "python3 -c \"open('a','w').write('x')\"",
  "python3 -c \"print(\\\"a\\\"); open('f','w')\"",
  "patch a.ts /tmp/fix.patch",
  "dd if=/dev/zero of=a",
  'echo "a \\" b" > out.txt',
  'echo "\\"; rm x"; rm a',
]

describe("SRQ-RAT-075: the places a shell command writes to", () => {
  for (const command of HARMLESS) {
    it(`lets pass: ${command.replace(/\n/g, " ⏎ ").slice(0, 90)}`, () => assert.equal(findWrite(command), undefined))
  }
  for (const command of WRITING) {
    it(`refuses: ${command.replace(/\n/g, " ⏎ ").slice(0, 90)}`, () => assert.ok(findWrite(command)))
  }

  it("lets every program run in a worktree, and still sees a path back into the primary checkout", () => {
    assert.equal(findWrite("npm run build && rm -rf dist", WORKTREE), undefined)
    assert.ok(findWrite(`cp dist/a.js ${PRIMARY}/dist/a.js`, WORKTREE))
    assert.ok(findWrite(`P=${PRIMARY}; cd $P && npm run build`, WORKTREE))
  })

  it("resolves the home folder", () => {
    const homePrimary = join(homedir(), ".rattorney-test-primary")
    const homeWorktree = join(homedir(), ".rattorney-test-worktree")
    assert.ok(
      findPrimaryCheckoutWrite({
        tool: "bash",
        input: { command: "echo x >> ~/.rattorney-test-primary/notes.txt" },
        cwd: homeWorktree,
        primaryRoot: homePrimary,
        linkDirs: ["shared"],
        safeCommands: ["wotter"],
        rawWrittenPaths: [],
      }),
      "~ expansion into the primary checkout must be flagged as a primary write",
    )
    assert.equal(
      findPrimaryCheckoutWrite({
        tool: "bash",
        input: { command: "echo x >> ~/.rattorney-test-outside/notes.txt" },
        cwd: homeWorktree,
        primaryRoot: homePrimary,
        linkDirs: ["shared"],
        safeCommands: ["wotter"],
        rawWrittenPaths: [],
      }),
      undefined,
      "~ expansion outside the primary checkout must be allowed",
    )
  })
})

describe("SRQ-RAT-075: Windows UNC and drive-letter paths", () => {
  const WIN_WORKTREE = "\\\\wsl.localhost\\Ubuntu\\repo\\worktree"
  const WIN_PRIMARY = "\\\\wsl.localhost\\Ubuntu\\repo\\primary"

  for (const command of [
    `cd ${WIN_WORKTREE} && npm run build`,
    `cd "${WIN_WORKTREE}" && npm test`,
    `cd \\\\wsl$\\Ubuntu\\repo\\worktree && npm test`,
    `Set-Location ${WIN_WORKTREE} && npm test`,
    `Set-Location -Path "C:\\Users\\dev\\other-repo" && mvn test`,
    `Set-Location -LiteralPath 'C:\\Users\\dev\\other-repo' && mvn test`,
    `git -C "C:\\Users\\dev\\other-repo" checkout -- file.txt`,
    `cd C:\\Users\\dev\\other-repo && mvn test`,
    `echo ok > C:\\Users\\dev\\other-repo\\out.txt`,
  ]) {
    it(`allows external/worktree Windows command: ${command}`, () => {
      assert.equal(findWrite(command, WIN_PRIMARY), undefined)
    })
  }

  for (const command of [
    `cd ${WIN_PRIMARY} && npm test`,
    `Set-Location ${WIN_PRIMARY} && npm test`,
    `Set-Location C:\\Users\\dev\\other-repo > ${WIN_PRIMARY}\\out.txt`,
    `cd C:\\Users\\dev\\other-repo && rm ${WIN_PRIMARY}\\src\\leak.ts`,
    `cd \\\\wsl$\\Ubuntu\\$UNKNOWN && npm test`,
    `Set-Location \\\\wsl$\\Ubuntu\\$UNKNOWN && npm test`,
    `git -C "${WIN_PRIMARY}" checkout -- a.ts`,
  ]) {
    it(`refuses primary-targeting Windows command: ${command}`, () => {
      assert.ok(findWrite(command, WIN_PRIMARY))
    })
  }

  it("attributes Set-Location + write refusals to the writing part, not Set-Location", () => {
    const write = findWrite(`Set-Location ${WIN_PRIMARY} && npm test`, WIN_PRIMARY)
    assert.ok(write)
    assert.equal(write.part, "npm test")
  })

  it("blocks file-write tools targeting primary checkout via UNC path while allowing worktree and drive paths", () => {
    assert.ok(
      findPrimaryCheckoutWrite({
        tool: "edit_file",
        input: {},
        cwd: WIN_PRIMARY,
        primaryRoot: PRIMARY,
        linkDirs: ["shared"],
        rawWrittenPaths: [`${WIN_PRIMARY}\\src\\leak.ts`],
      }),
    )
    assert.equal(
      findPrimaryCheckoutWrite({
        tool: "edit_file",
        input: {},
        cwd: WIN_PRIMARY,
        primaryRoot: PRIMARY,
        linkDirs: ["shared"],
        rawWrittenPaths: [`${WIN_WORKTREE}\\src\\ok.ts`],
      }),
      undefined,
    )
    assert.equal(
      findPrimaryCheckoutWrite({
        tool: "edit_file",
        input: {},
        cwd: WIN_PRIMARY,
        primaryRoot: PRIMARY,
        linkDirs: ["shared"],
        rawWrittenPaths: ["C:\\Users\\dev\\other-repo\\ExampleService.java"],
      }),
      undefined,
    )
  })
})

describe("SRQ-RAT-075: the refusal names the part it is about", () => {
  const facts = { repoRoot: PRIMARY, repoCommon: `${PRIMARY}/.git`, gitDir: `${PRIMARY}/.git`, branch: "main", isPrimaryCheckout: true }
  it("says which program it cannot see into and how to run it elsewhere", () => {
    const write = findWrite("ls; node -e 'console.log(1)'")
    const { reason } = checkoutGuardVerdict(facts, "block", { sessionWorktree: WORKTREE, write })
    assert.match(reason ?? "", /cannot see what `node -e 'console\.log\(1\)'` writes/)
    assert.match(reason ?? "", /cd \/repo\/worktree && …/)
  })
  it("quotes the part that writes", () => {
    const { reason } = checkoutGuardVerdict(facts, "block", { write: findWrite("ls && touch a") })
    assert.match(reason ?? "", /The part that writes there: `touch a`/)
  })
})

describe("SRQ-RAT-075: pulling main is exempt from the primary-checkout guard", () => {
  for (const command of [
    "git pull",
    "git pull --ff-only",
    "git pull --rebase",
    "git pull --rebase=merges",
    "git pull -q --ff-only origin",
    "git pull origin main",
    "git pull --ff-only origin main",
    "git pull origin refs/heads/main",
    `git -C ${PRIMARY} pull --ff-only origin main`,
    `wsl -e bash -lc "cd ${PRIMARY} && git pull --ff-only origin main"`,
    "wsl -e git pull --ff-only origin main",
    "wsl.exe -d Ubuntu -- bash -lc 'git pull origin main'",
  ]) {
    it(`allows on main: ${command}`, () => {
      assert.equal(findWrite(command, PRIMARY, "main"), undefined)
    })
  }

  it("allows explicit origin main even when primaryBranch is omitted, while refusing bare git pull", () => {
    assert.equal(findWrite("git pull --ff-only origin main", PRIMARY), undefined)
    assert.ok(findWrite("git pull", PRIMARY))
    assert.ok(findWrite("git pull origin", PRIMARY))
  })

  for (const command of [
    "git pull origin feature",
    "git pull origin main:other",
    "git pull origin main extra",
    "git -c core.sshCommand=evil pull origin main",
    "git --config-env=core.sshCommand=EVIL pull origin main",
    "git pull --upload-pack=evil origin main",
    "git pull -u evil origin main",
    "git pull --unknown-flag origin main",
    "git pull origin main > out.txt",
    "git pull origin main && rm README.md",
    "git pull origin main $(touch leak)",
    `wsl -e bash -lc "cd ${PRIMARY} && git pull origin feature"`,
    `wsl -e bash -lc "cd ${PRIMARY} && git pull origin main && rm README.md"`,
    'wsl -e bash -lc "git pull origin $BRANCH"',
  ]) {
    it(`refuses even on main: ${command}`, () => {
      assert.ok(findWrite(command, PRIMARY, "main"))
    })
  }

  for (const command of ["git pull", "git pull origin", "git pull origin main", "git pull --ff-only origin main"]) {
    it(`refuses when primary checkout is on a non-main branch: ${command}`, () => {
      assert.ok(findWrite(command, PRIMARY, "feature/other"))
    })
  }
})

describe("python code that only reads", () => {
  for (const code of [
    "import os,json;print(json.load(open(os.path.expanduser('~/a.json'), encoding='utf-8')))",
    "from collections import Counter\nprint(Counter('aab'))",
    "import re; print(re.compile('a').pattern, open('a', 'rb').read())",
  ]) it(`knows: ${code.slice(0, 60)}`, () => assert.equal(pythonOnlyReads(code), true))
  for (const code of [
    "import os; os.remove('a')",
    "import os as o; o.remove('a')",
    "from os import remove; remove('a')",
    "import json, shutil",
    "if 1: import subprocess",
    "x=1 if 1 else 0; exec('import os')",
    "open('a', 'a')",
    "open('a', mode=m)",
    "o = open; o('a','w')",
    "open(*args)",
    "from pathlib import Path; Path('a').write_text('x')",
    "print(().__class__)",
    "import sys; sys.modules['os'].remove('a')",
    "import os; os.environ['A']='b'",
  ]) it(`does not vouch for: ${code.slice(0, 60)}`, () => assert.equal(pythonOnlyReads(code), false))
})
