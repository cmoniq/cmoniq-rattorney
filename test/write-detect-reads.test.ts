import test from "node:test"
import assert from "node:assert/strict"
import { commandChangesSomething } from "../src/core/write-detect.js"

/**
 * The reads that a read-only message refused on 2026-12-21 (D12: a read-only message blocks
 * writes, and only writes).
 *
 * A session whose message was recorded as read-only could no longer read the journal of a
 * service, count its processes or print a value that a command substitution computes. The check
 * judges the commands inside a substitution like every other command, and it knows the forms of
 * journalctl and systemctl that only read.
 *
 * Proves TST-RAT-002.
 */

const READS = [
  // The commands of the refusals, without the paths of the machine.
  'journalctl --user -u taskybara --since "2026-12-21 01:30" --no-pager -o short-iso | grep -v -i -E "gateway serves" | uniq -c -f3 | tail -14 | cut -c1-230',
  'ps -eo etime,args | grep -E "opencode run" | grep -v grep | cut -c1-150; echo "count: $(ps -eo args | grep -E \'opencode run\' | grep -v grep | wc -l)"',
  // The refusal ran `rattorney request list`, which is no verb of rattorney and stays a write.
  "rattorney request status --session ses_example 2>&1 | grep -E '\"id\"|\"state\"' | paste - - - | head -20",
  // The forms around them.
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
  // Read-only rizzstructions CLI subcommands.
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
]

const WRITES = [
  "tracehound install-skill",
  "tracehound remove-skill",
  "tracehound uninstall",
  "tracehound unknown-verb",
  // Mutating or unknown rizzstructions CLI subcommands stay writes.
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
  // A substitution runs its commands: a write inside it is a write.
  "echo $(rm -rf build)",
  "echo `touch marker`",
  'echo "$(cat a > b)"',
  "h=$(mktemp -d)",
  // A substitution in the place of the command runs whatever it prints.
  "$(echo rm) -rf build",
  // A substitution the check cannot close stays a write.
  "echo $(ps -eo args",
  // The command around a read substitution still counts.
  "cat $(ls) > out.txt",
]

test("TST-RAT-002: the reads that a read-only message refused on 2026-12-21 are reads", () => {
  for (const command of READS) assert.equal(commandChangesSomething(command), false, command)
})

test("TST-RAT-002: a write inside or around a command substitution stays a write", () => {
  for (const command of WRITES) assert.equal(commandChangesSomething(command), true, command)
})
