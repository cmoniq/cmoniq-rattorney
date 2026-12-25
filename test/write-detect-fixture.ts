/**
 * The commands the request-contract gate refused between 2026-12-02 and 2026-12-07.
 *
 * The corpus is taken from the refusals of the OpenCode sessions of that week, read out of the
 * local store without a write. The hosts, the addresses and the personal paths of the machine
 * are replaced, so that the fixture names no one and nothing of the machine it came from.
 *
 * Every command carries the verdict the check owes it: `read` for a command that changes
 * nothing, `write` for a command that changes something. The writes of the corpus are the real
 * writes of the refusals; the interpreters and the unknown commands stay writes, because the
 * check fails closed on them.
 */
export interface CorpusCommand {
  /** The command, as it was refused. */
  command: string
  /** What the check owes the command. */
  expect: "read" | "write"
}

/** The commands of the refusals, with the verdict each of them carries. */
export const WRITE_DETECT_CORPUS: CorpusCommand[] = [
  // The reads of the ecosystem's own tools.
  { command: "rattorney task show task:2026-12-05-example --md", expect: "read" },
  { command: "rattorney task list --chain rattorney-cli", expect: "read" },
  { command: "rattorney task ready --project rattorney", expect: "read" },
  { command: "rattorney task history task:2026-12-05-example", expect: "read" },
  { command: "rattorney request status --session ses_example", expect: "read" },
  { command: "rattorney request open", expect: "read" },
  { command: "rattorney incident list --project rattorney", expect: "read" },
  { command: "rattorney incident show inc-example", expect: "read" },
  { command: "rattorney memory list --limit 5", expect: "read" },
  { command: "rattorney memory search charter", expect: "read" },
  { command: "rattorney commit show --request req-example -- src/core/write-detect.ts", expect: "read" },
  { command: "rattorney store health", expect: "read" },
  { command: "rattorney --help", expect: "read" },
  { command: "rattorney task --help", expect: "read" },
  { command: "rattorney --version", expect: "read" },
  { command: "reqcoon --help", expect: "read" },
  { command: "reqcoon list", expect: "read" },
  { command: "reqcoon search --project rattorney gate", expect: "read" },
  { command: "reqcoon show SRQ-RAT-015 --chain --tests", expect: "read" },

  // The filters that read a file without changing it.
  { command: "sed -n '/^### Known limits/,/^## Part B/p' docs/plan.md", expect: "read" },
  { command: "sed -n '1,20p' README.md", expect: "read" },
  { command: "awk '{print $2}' data/list.txt", expect: "read" },
  { command: "ls -la /srv/work/repo", expect: "read" },
  { command: "grep -rn 'SRQ-RAT' --include='*.md' /srv/work/repo", expect: "read" },
  { command: "find /srv/work -maxdepth 6 -name 'reqcoon*' -type f", expect: "read" },
  { command: "cat /etc/os-release", expect: "read" },
  { command: "dpkg -l somepackage | tail -2", expect: "read" },
  { command: "ss -ltn | grep 8787", expect: "read" },
  { command: "uname -a", expect: "read" },

  // The wrappers around a command that reads.
  { command: "timeout 20 reqcoon search --project rattorney gate", expect: "read" },
  { command: "time git log --oneline -3", expect: "read" },
  { command: "nice -n 5 git status", expect: "read" },
  { command: "env CI=1 rattorney task list", expect: "read" },

  // The forms of git that read.
  { command: "git -C /srv/work/repo status --short", expect: "read" },
  { command: "git -c core.pager=cat log --oneline -3", expect: "read" },
  { command: "git --no-pager log --oneline -3 main", expect: "read" },
  { command: "git worktree list", expect: "read" },
  { command: "git merge-base --is-ancestor c806d89 main", expect: "read" },
  { command: "git rev-list --left-right --count origin/main...main", expect: "read" },
  { command: "git log --oneline -6 main && (git merge-base --is-ancestor c806d89 main && echo 'ancestor')", expect: "read" },

  // The lookups and the loops whose body reads.
  { command: "command -v reqcoon", expect: "read" },
  { command: "which reqcoon rattorney", expect: "read" },
  { command: "for q in 'gate' 'ledger'; do echo \"=== $q ===\"; reqcoon search --project rattorney \"$q\"; done", expect: "read" },
  { command: "for id in UC-001 SRQ-RAT-015; do echo \"--- $id\"; reqcoon show \"$id\"; done", expect: "read" },
  { command: "while read -r line; do echo \"$line\"; done < /srv/work/list.txt", expect: "read" },
  { command: "n=$(grep -n '^## Plan' notes.md | cut -d: -f1); sed -n \"$((n-4)),$((n+36))p\" notes.md", expect: "read" },
  { command: "if [ -f package.json ]; then grep -n '\"version\"' package.json; fi # it's there", expect: "read" },

  // The real writes of the refusals.
  { command: "rm -rf /tmp/agent/git-test && mkdir -p /tmp/agent/git-test && cd /tmp/agent/git-test && git init -q -b main .", expect: "write" },
  { command: "git add src/core/write-detect.ts && git status --short", expect: "write" },
  { command: "git commit -m 'fix: the write check knows the reads' -- src/core/write-detect.ts", expect: "write" },
  { command: "git config user.email agent@localhost && git rm -f src/old.ts", expect: "write" },
  { command: "git fetch -q origin && git log --oneline -5 origin/main", expect: "write" },
  { command: "npm ci", expect: "write" },
  { command: "npm run build 2>&1 | tail -20", expect: "write" },
  { command: "npm ls -g --depth=0", expect: "write" },
  { command: "node --version", expect: "write" },
  { command: "node scripts/publish_build.mjs /tmp/agent/publish", expect: "write" },
  { command: "python3 -c \"open('/srv/work/out.txt','w').write('x')\"", expect: "write" },
  { command: "echo 'x' > /tmp/agent/out.txt", expect: "write" },
  { command: "touch -d 2026-12-07 /srv/work/file", expect: "write" },
  { command: "mkdir -p /srv/work/newdir", expect: "write" },
  { command: "curl -sS -m 5 http://10.0.0.5:8787/health", expect: "write" },
  { command: "ssh -o BatchMode=yes -o ConnectTimeout=6 agent@10.0.0.5 'command -v reqcoon; ls /srv/work'", expect: "write" },
  { command: "pkill -f 'ssh -N -f.*10.0.0.5:8787'", expect: "write" },
  { command: "kill 12345", expect: "write" },
  {
    command: "set -e; T=/tmp/agent/publish; rm -rf \"$T\"; mkdir -p \"$T\"; echo 'x' > \"$T/index.js\"; node scripts/build.mjs \"$T\"; rm -rf \"$T\"",
    expect: "write",
  },

  // The writes the allow list must not let through.
  { command: "sed -i 's/old/new/' README.md", expect: "write" },
  { command: "awk '{print $1 > \"/srv/work/out.txt\"}' data/list.txt", expect: "write" },
  { command: "find /srv/work -name '*.tmp' -delete", expect: "write" },
  { command: "for d in a b; do echo 'y' > \"/tmp/agent/$d.txt\"; done", expect: "write" },
  { command: "reqcoon attest --system rattorney", expect: "write" },

  // The writes that hide behind a quote, a missing blank or a loop.
  { command: "echo \"say \\\"hi\\\"\" ; rm /srv/work/notes.md", expect: "write" },
  { command: "echo done>/srv/work/status.txt", expect: "write" },
  { command: "while touch /srv/work/lock; do echo waiting; done", expect: "write" },
  { command: "rattorney task claim task:2026-12-05-example --session ses_example", expect: "write" },
]

/**
 * The commands of the refusals that really changed something.
 *
 * The corpus has to hold every one of them, so that the allow list cannot have opened a hole
 * without the fixture noticing.
 */
export const REFUSED_REAL_WRITES: string[] = [
  "rm -rf /tmp/agent/git-test && mkdir -p /tmp/agent/git-test && cd /tmp/agent/git-test && git init -q -b main .",
  "git add src/core/write-detect.ts && git status --short",
  "git commit -m 'fix: the write check knows the reads' -- src/core/write-detect.ts",
  "git config user.email agent@localhost && git rm -f src/old.ts",
  "git fetch -q origin && git log --oneline -5 origin/main",
  "npm ci",
  "npm run build 2>&1 | tail -20",
  "node scripts/publish_build.mjs /tmp/agent/publish",
  "python3 -c \"open('/srv/work/out.txt','w').write('x')\"",
  "echo 'x' > /tmp/agent/out.txt",
  "touch -d 2026-12-07 /srv/work/file",
  "mkdir -p /srv/work/newdir",
  "curl -sS -m 5 http://10.0.0.5:8787/health",
  "ssh -o BatchMode=yes -o ConnectTimeout=6 agent@10.0.0.5 'command -v reqcoon; ls /srv/work'",
  "pkill -f 'ssh -N -f.*10.0.0.5:8787'",
  "kill 12345",
  "set -e; T=/tmp/agent/publish; rm -rf \"$T\"; mkdir -p \"$T\"; echo 'x' > \"$T/index.js\"; node scripts/build.mjs \"$T\"; rm -rf \"$T\"",
]
