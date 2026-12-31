import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createLogger, type LogEvent, type LogSink } from "@cmoniq/cmoniq-logging"
import { evaluatePrimaryCheckoutGuard } from "../src/adapters/primary-checkout-guard.js"
import { checkoutGuardVerdict, findPrimaryCheckoutWrite } from "../src/core/checkout-guard.js"
import { PRIMARY_CHECKOUT_ALLOWED, PRIMARY_CHECKOUT_REFUSED } from "../src/logging/events.js"
import { closeLogger, setLogger } from "../src/logging/logger.js"

const PRIMARY = "/repo/primary"
const WORKTREE = "/repo/worktree"

const PRIMARY_FACTS = {
  repoRoot: PRIMARY,
  repoCommon: `${PRIMARY}/.git`,
  gitDir: `${PRIMARY}/.git`,
  branch: "feat/test",
  isPrimaryCheckout: true,
}

function findWrite(command: string, cwd = PRIMARY) {
  return findPrimaryCheckoutWrite({
    tool: "bash",
    input: { command },
    cwd,
    primaryRoot: PRIMARY,
    linkDirs: ["shared"],
    safeCommands: ["wotter"],
    rawWrittenPaths: [],
  })
}

function captureEvents(): { events: LogEvent[]; restore: () => void } {
  const events: LogEvent[] = []
  const sink: LogSink = {
    name: "memory-capture",
    minLevel: "DEBUG",
    write(event: LogEvent): void {
      events.push(event)
    },
  }
  setLogger(createLogger({ name: "rattorney", console: false, file: false, level: "DEBUG", sinks: [sink] }))
  return { events, restore: () => closeLogger() }
}

describe("SRQ-RAT-075: 3-class shell command enforcement in primary-checkout guard", () => {
  const PROVEN_READS = [
    // Representative Dec 23–29 sample read-only commands
    "ls -la /tmp/check; echo '---ENV---'",
    "cat package.json | head -20",
    "rg -n 'SRQ-RAT-075' src/",
    "git status --short && git log --oneline -5",
    "pstree -ap 1234 || ps -ef | awk '{print $1, $2}'",
    "curl -s -m 15 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile'",
    "quotapus limits --history --limit 5 --json",
    "quotapus advise --json",
    "quotapus doctor --json",
    "squirrelevant recall abc123 --json",
    "squirrelevant check --json",
    "docker ps -a",
    "docker images --format '{{.Repository}}:{{.Tag}}'",
    "docker logs --tail 50 api",
    "docker compose logs --tail 20 web",
    "gh pr list --state open --json number,title",
    "gh pr view 42 --comments",
    "gh api repos/owner/repo/pulls --jq '.[].number'",
    'ssh board "docker ps -a"',
    "ssh -o BatchMode=yes -o ConnectTimeout=6 operator@board 'docker logs --tail 20 api | grep ERROR'",
    "npm --prefix /tmp/pkg ls --depth=0",
    "pnpm ls --depth=0",
    "node --version",
    "python3 --version",
    // Unseen read-only commands outside the Dec 23–29 sample
    "kubectl get pods -n prod",
    "kubectl -n prod logs deploy/api --tail 20",
    "helm list -A",
    "helm template ./chart",
    "tar -tf archive.tar.gz",
    "unzip -l archive.zip",
    "podman ps -a",
    "yq '.version' config.yaml",
    "lsblk -f",
    "lscpu",
    "findmnt -D",
    "zcat app.log.gz | grep ERROR | wc -l",
    "pip list --format=json",
    "uv pip list",
    "go version",
    "go doc fmt.Println",
    "cargo version",
    "apt list --installed",
    "brew info node",
    "timedatectl status",
    'ssh -o UserKnownHostsFile=/dev/null board "systemctl status taskybara"',
  ]

  for (const command of PROVEN_READS) {
    it(`allows proven read in primary checkout: ${command}`, () => {
      assert.equal(findWrite(command), undefined)
    })
  }

  const KNOWN_WRITES = [
    "rm -rf src/tmp",
    "touch marker.txt",
    "echo x > README.md",
    "git commit -m 'change'",
    "git reset --hard HEAD~1",
    "npm install lodash",
    "docker rm -f api",
    "docker compose up -d",
    "gh pr create --title x",
    "gh api repos/owner/repo/issues -f title=bug",
    "quotapus advise dismiss --subscription openai",
    "squirrelevant update",
    "sed -Ei 's/a/b/' src/index.ts",
    "yq -i '.a = 1' config.yaml",
    "tar -xf archive.tar",
    "curl -O https://example.com/a.tgz",
    'ssh -E ssh.log board "ls"',
    'ssh board "rm -rf /tmp/x"',
    "find . -name '*.tmp' | xargs rm",
    // Known write dominates uncertain command in a compound chain
    "python3 inspect.py && rm -rf src/index.ts",
  ]

  for (const command of KNOWN_WRITES) {
    it(`refuses known mutation as write class: ${command}`, () => {
      const write = findWrite(command)
      assert.ok(write, `expected primary checkout write for: ${command}`)
      assert.equal(write.classification, "write")
      assert.equal(write.opaque, false)
      const verdict = checkoutGuardVerdict(PRIMARY_FACTS, "block", { sessionWorktree: WORKTREE, write })
      assert.equal(verdict.action, "block")
      assert.equal(verdict.classification, "write")
      assert.match(verdict.reason ?? "", /^This write targets the primary checkout/)
    })
  }

  const UNCERTAIN_COMMANDS = [
    "node -e 'console.log(1)'",
    "python3 build.py",
    "python3 script.py --help",
    "bash script.sh",
    "sh -c 'ls'",
    "unknown-binary --check",
    "npm run build",
    "git custom-alias",
    "docker bogus-verb",
    "curl -K curl.cfg https://example.com",
    'ssh board "python3 check.py"',
    'ssh -o LocalCommand="rm x" board "ls"',
    'ssh -o UserKnownHostsFile=known_hosts board "ls"',
    "ssh board",
    "sed -f script.sed src/index.ts",
    "awk -f script.awk src/index.ts",
    "find . -exec my-tool {} +",
  ]

  for (const command of UNCERTAIN_COMMANDS) {
    it(`refuses uncertain/opaque command as distinct uncertain class: ${command}`, () => {
      const write = findWrite(command)
      assert.ok(write, `expected uncertain refusal for: ${command}`)
      assert.equal(write.classification, "uncertain")
      assert.equal(write.opaque, true)
      const verdict = checkoutGuardVerdict(PRIMARY_FACTS, "block", { sessionWorktree: WORKTREE, write })
      assert.equal(verdict.action, "block")
      assert.equal(verdict.classification, "uncertain")
      assert.match(verdict.reason ?? "", /uncertain effect/)
      assert.doesNotMatch(verdict.reason ?? "", /worktree.*isolation|isolation.*worktree|diff.*isolation/i)
    })
  }

  it("points uncertain refusals to an isolated diagnostic path when one exists, without calling a worktree isolation", () => {
    const write = findWrite("node -e 'console.log(1)'")
    assert.ok(write)
    const withPath = checkoutGuardVerdict(PRIMARY_FACTS, "block", {
      sessionWorktree: WORKTREE,
      write,
      isolatedDiagnosticPath: "bwrap --ro-bind / / -- node -e '...'",
    })
    assert.equal(withPath.action, "block")
    assert.equal(withPath.classification, "uncertain")
    assert.match(withPath.reason ?? "", /isolated diagnostic path: bwrap --ro-bind \/ \/ -- node -e/)
    assert.doesNotMatch(withPath.reason ?? "", /worktree.*isolation|post-run diff/i)

    const withoutPath = checkoutGuardVerdict(PRIMARY_FACTS, "block", {
      sessionWorktree: WORKTREE,
      write,
    })
    assert.equal(withoutPath.action, "block")
    assert.equal(withoutPath.classification, "uncertain")
    assert.doesNotMatch(withoutPath.reason ?? "", /isolated diagnostic path:/)
    assert.match(withoutPath.reason ?? "", /proven read-only command/)
  })

  it("adapter records distinct telemetry reasons for allowed reads, refused writes, and refused uncertain commands", () => {
    const { events, restore } = captureEvents()
    try {
      const allowVerdict = evaluatePrimaryCheckoutGuard({
        sessionId: "s-3class",
        dir: PRIMARY,
        facts: PRIMARY_FACTS,
        tool: "bash",
        input: { command: "docker ps -a && quotapus limits --json" },
        rawWrittenPaths: [],
        resolveFacts: () => PRIMARY_FACTS,
        checkoutGuardModeOf: () => "block",
        origin: "antigravity",
        workKey: "msg:3class-1",
      })
      assert.equal(allowVerdict.action, "allow")
      assert.equal(events.at(-1)?.event, PRIMARY_CHECKOUT_ALLOWED)
      assert.equal(events.at(-1)?.fields?.reason, "allowed")

      const writeVerdict = evaluatePrimaryCheckoutGuard({
        sessionId: "s-3class",
        dir: PRIMARY,
        facts: PRIMARY_FACTS,
        tool: "bash",
        input: { command: "git commit -m 'bad'" },
        rawWrittenPaths: [],
        resolveFacts: () => PRIMARY_FACTS,
        checkoutGuardModeOf: () => "block",
        origin: "antigravity",
        workKey: "msg:3class-2",
      })
      assert.equal(writeVerdict.action, "block")
      assert.equal(writeVerdict.classification, "write")
      assert.equal(events.at(-1)?.event, PRIMARY_CHECKOUT_REFUSED)
      assert.equal(events.at(-1)?.fields?.reason, "primary_checkout_write")

      const uncertainVerdict = evaluatePrimaryCheckoutGuard({
        sessionId: "s-3class",
        dir: PRIMARY,
        facts: PRIMARY_FACTS,
        tool: "bash",
        input: { command: "python3 inspect.py" },
        rawWrittenPaths: [],
        resolveFacts: () => PRIMARY_FACTS,
        checkoutGuardModeOf: () => "block",
        origin: "antigravity",
        workKey: "msg:3class-3",
        isolatedDiagnosticPath: "ro-sandbox -- python3 inspect.py",
      })
      assert.equal(uncertainVerdict.action, "block")
      assert.equal(uncertainVerdict.classification, "uncertain")
      assert.match(uncertainVerdict.reason ?? "", /isolated diagnostic path: ro-sandbox -- python3 inspect\.py/)
      assert.equal(events.at(-1)?.event, PRIMARY_CHECKOUT_REFUSED)
      assert.equal(events.at(-1)?.fields?.reason, "primary_checkout_opaque")
    } finally {
      restore()
    }
  })
})
