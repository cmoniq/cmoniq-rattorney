<!-- generated: public-kit.docs-breadcrumb -->
<p align="left">
  <img src="../assets/icon.svg" alt="rattorney" width="28" height="28" align="absmiddle" />
  &nbsp;&nbsp;
  <a href="../README.md">README</a> &nbsp;/&nbsp; <a href="quickstart.md">Quickstart</a> &nbsp;/&nbsp; <strong>Technical Reference</strong> &nbsp;/&nbsp; <a href="../llms.txt"><code>llms.txt</code></a>
</p>
<!-- /generated -->

# rattorney Technical Reference

Authoritative specification of `@cmoniq/cmoniq-rattorney` — CLI command groups, exit codes, JSON configuration and 11 feature toggles, storage backends, 26 stdio MCP tools, git hooks and commit approval ledger, worktree landing, and source build/test commands.

<!-- generated: public-kit.reference-jump -->
> **Jump to:** [Command-Line Interface](#command-line-interface) · [Configuration File](#configuration-file) · [MCP Server (26 Tools)](#mcp-server-26-tools) · [Git Hooks & Commit Approval Ledger](#git-hooks--commit-approval-ledger) · [Session Worktrees & Cleanup Janitor](#session-worktrees--cleanup-janitor) · [Task Overview Web UI (rattorney ui)](#task-overview-web-ui-rattorney-ui) · [Context Landmarks & Compaction Markers](#context-landmarks--compaction-markers) · [Build & Test (From Source)](#build--test-from-source)
<!-- /generated -->

---

## Command-Line Interface

```text
# Lifecycle
rattorney init [--yes] [--json]
rattorney update [--repo <dir>] [--json]
rattorney doctor [--repo <dir>] [--json]
rattorney uninstall [--repo <dir>] [--purge] [--json]

# Request contract
rattorney request prompt     --session <id> --text "<prompt>" [--repo <dir>]
rattorney request reading    --session <id> (--json '<json>' | --stdin | --chat "<line>")
rattorney request clarify    --session <id> [--request <id>] (--question "<text>" | --json '<json>')
rattorney request question   --session <id> [--request <id>] [--question "<text>"] [--json '<json>' | --stdin]
rattorney request validation --session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result "..."] [--evidence "..."] [--paths "<a,b>"] [--repo <dir>]
rattorney request response   --session <id> --text "<response>"
rattorney request status     [--session <id>]
rattorney request session    [--session <id>] [--fields] [--sources] [--reading] [--history] [--all-origins] [--full]
rattorney request thread     --request <id>
rattorney request open       [--session <id>]
rattorney request close      --kind accepted|superseded --ids "<id1,id2>" [--reason "..."]

# Tasks, incidents, and memories
rattorney task create        --project <id> --title "<title>" [--status backlog|open|ongoing|blocked] [--chain <name>] [--tags "<t1,t2>"] [--blocked-by "<id1,id2>"] [--requirements "<id1,id2>"] [--verify "<check>" ...] [--body "<md>" | --body-file <path> | --stdin] [--batch-model <model> --room-estimate <share>] [--task-focus '<json>'] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>]]
rattorney task list          [--project <id>] [--status "<s1,s2>"] [--effective "<e1,e2>"] [--chain <name>] [--tags "<t1,t2>"] [--handoff-to agent|human] [--host <name>] [--all]
rattorney task maintenance   [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]
rattorney task ready         [--project <id>] [--chain <name>] [--tags "<t1,t2>"] [--host <name>] [--ignore-room-plan]
rattorney task show          <id> [--md] [--diff --since <time>]
rattorney task history       <id> [--md]
rattorney task supersede-attempt <id> --commit <sha> --by <sha> --reason "<text>" --session <id>
rattorney task delivery      <id> --session <id> --attempt <n> --record "<json>"
rattorney task confirm-delivery <id> --reason "<what was repaired>" [--session <id>]
rattorney task claim         <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff]
rattorney task renew         <id> [--session <id>] [--lease-min <n>]
rattorney task release       <id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] [--note "<md>"] [--status open|backlog|blocked]]
rattorney task handoff       <id> --to agent|human --summary "<text>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note "<md>"] [--status open|backlog|blocked] [--session <id>] [--force]
rattorney task update        <id> [--title "<title>"] [--body "<md>" | --body-file <path> | --stdin] [--project <id>] [--chain <name> | --clear-chain] [--tags "<t1,t2>" | --clear-tags | --add-tag <t> --remove-tag <t>] [--blocked-by "<id1,id2>" | --clear-blocked-by] [--expect "<old1,old2|none>"] [--requirements "<id1,id2>"] [--status backlog|open|ongoing|blocked] [--batch-model <model> --room-estimate <share>] [--task-focus '<json>'] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] | --clear-handoff]
rattorney task snooze        <id> (--until <YYYY-MM-DD> | --clear)
rattorney task plan          <id> --json '<room plan>' | --batch [--json '<array>']
rattorney task focus-step    <id> --action conclude|skip [--step <1-based>] [--evidence "<text>"] [--reason "<text>"]
rattorney task verify        <id> [--revision <sha>] (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]
rattorney task rename-check  <id> (--index <1-based> | --check "<exact>") --new-check "<new text>"
rattorney task note          <id> --text "<md>" [--kind handoff|problem|info|decision] [--approval-id <id> --content-hash <sha256>]
rattorney task edit          <id>
rattorney task close         <id> [--resolution completed|dropped|declined|superseded] [--force]
rattorney task export        [--dir <out-dir>] [--status "<s1,s2>"]
rattorney incident open      --project <id> --title "<title>" [--severity low|medium|high|critical] [--evidence "..."] [--tags "<t1,t2>"]
rattorney incident list      [--project <id>] [--status "<s1,s2>"] [--tags "<t1,t2>"]
rattorney incident show      <id>
rattorney incident update    <id> [--status open|investigating|mitigated|resolved] [--evidence "..."] [--root-cause "..."] [--link-task <taskId>] [--tags "<t1,t2>" | --clear-tags | --add-tag <t> --remove-tag <t>]
rattorney memory add         --title "<title>" (--body "<md>" | --body-file <path> | --stdin) [--kind decision|mechanism|preference|episode] [--date <YYYY-MM-DD>] [--tags "<a,b>"] [--id <id>] [--supersedes "<id1,id2>"]
rattorney memory list        [--kind decision|mechanism|preference|episode] [--tags "<a,b>"] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--supersedes <id>] [--include-superseded] [--limit <n>] [--as-json]
rattorney memory show        <id> [--as-json]
rattorney memory search      "<text>" [--kind decision|mechanism|preference|episode] [--tags "<a,b>"] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--include-superseded] [--limit <n>] [--as-json]
rattorney memory import      [--dir <dir>] [--index <n>] [--dry-run] [--include-readme]
rattorney memory export      [--out <dir>]

# Commit gate, hooks, worktrees, and landing
rattorney commit show        [--request <id>] [--repo <dir>] [--] [paths...]
rattorney commit approve     [--request <id>] [--session <id>] [--from <tip-sha>] [--all] [--allow-unvalidated] [--repo <dir>] [--] [paths...]
rattorney commit attest      --sha <sha> [--request <id>] [--session <id>] [--repo <dir>]
rattorney commit check-ledger [--sha <sha>] [--repo <dir>]
rattorney commit check-tree   --tree <sha>
rattorney commit ledger-entry [--sha <sha>] [--repo <dir>]
rattorney hook install       [--repo <dir>] [--local] [--no-seed] [--commit-msg | --no-commit-msg]
rattorney hook commit-msg    (<message-file> | --commit <sha>) [--repo <dir>] [--config <path>] [--force]
rattorney hook pre-commit | pre-merge-commit | post-commit | pre-push
rattorney worktree bootstrap [path] [--json]
rattorney worktree create    <branch> [--path <dir>] [--from <ref>] [--session <id>] [--json]
rattorney worktree session   <session-id> [--from <ref>] [--json]
rattorney worktree list      [--base <branch>] [--json]
rattorney worktree clean     [--apply] [--untouched-age <seconds>] [--attention-age <seconds>] [--fail-on-attention] [--path <dir>] [--json]
rattorney land               [--base <branch>] [--remote <name>] [--request <id>] [--session <id>] [--landed-ref-prefix <ref>] [--no-ff-base] [--dry-run] [--finish] [--keep-worktree] [--json]
rattorney primary realign    [--apply] [--json]

# Configuration, charter, store, skills, MCP, and HTTP service
rattorney config show        [--json]
rattorney config set         [--requests true|false] [--tasks true|false] [--incidents true|false] [--memories true|false] [--reqcoon-lookup true|false] [--commit-gate true|false] [--commit-format true|false] [--worktrees true|false] [--pipeline-wait true|false] [--documentation-warning true|false] [--prompt-provenance true|false] [--json]
rattorney config set         <store.key> <value> [--json]
rattorney config feature     <name> <true|false> [--json]
rattorney config migrate     [--apply] [--repo <dir>] [--json]
rattorney charter init       [--force]
rattorney charter show
rattorney charter render     [--short] [--section <clause>]
rattorney charter validate
rattorney charter audit
rattorney store init
rattorney store health
rattorney skills sync        [--ide auto|none|opencode|claude-code|antigravity|codex] [--dry-run] [--json]
rattorney skills check       [--ide <ides>] [--json]
rattorney skills render      [--ide <ide>] [--skill <id>] [--json]
rattorney mcp                [--repo <dir>] [--session <id>] [--require-session]
rattorney serve              [--host <host>] [--port <port>] [--base-path <path>] [--read-token <token>] [--supervise-read-token <token>] [--supervise-token <token>] [--decide-token <token>]
rattorney ui                 [--host <host>] [--port <port>] [--no-open]
rattorney reqflect <command> [options]
rattorney sync               [--dry-run] [--as-json]
rattorney conflict list      [--as-json]
rattorney conflict resolve   --id <db/document> --keep board|client
rattorney ide                <mcp|tools|settings> <command> [options]
rattorney telemetry          [status|preview|enable|mute|disable|reset-id] [--json]
rattorney feedback           [--rating 1-5] [--category <cat>] [--summary <text>] [--origin human|agent_assisted] [--ide <ide>] [--event-code <code>] [--dry-run|--send] [--json]
rattorney help
```

### CLI Contract & Exit Codes

- Every command level answers `--help` / `-h` with its own usage and exits `0`.
- Unknown commands, unknown flags, or flags belonging to another level are refused on `stderr` with nearest match and usage.
- Lifecycle commands (`init`, `update`, `doctor`, `uninstall`), `config`, `skills`, `worktree`, `land`, and `primary realign` accept `--json` for machine-readable `stdout`.

| Exit Code | Meaning |
| :--- | :--- |
| `0` | Command succeeded |
| `1` | Command or gate refused (missing reading, stale requirement context, unapproved commit tree, refused `land` or `land --dry-run`, failing doctor check, or store error) |
| `2` | Unknown command, unknown flag, or invalid CLI usage |

### Lifecycle On The Machine

The four lifecycle commands install rattorney, bring it up to date, check it, and take it off the machine again:

| Command | What it does |
| :--- | :--- |
| `rattorney init [--yes] [--json]` | Writes the configuration of the user, prepares the store, writes the charter, records the entry of rattorney in the registry of the tools of the machine, installs the shared IDE plugin slots for every detected agentic IDE, and delivers the skills through rizzler. Without `--yes` it names every step it would take and changes nothing. |
| `rattorney update [--repo <dir>] [--json]` | Moves the configurations to the current format, refreshes the entry of the registry, refreshes the IDE plugin slots, and delivers the skills again. The JSON answers name the slots in `ideSlots`. |
| `rattorney doctor [--repo <dir>] [--json]` | One entry per check - `config`, `store`, `charter`, `skills`, `registry`, and the `commit-msg-hook` of a repository that asks for it - with the command that repairs a failing one. |
| `rattorney uninstall [--repo <dir>] [--purge] [--json]` | Removes the skills, the entry of the registry, the hooks of the repository, and the shared IDE plugin slots. The slots stay when another registered tool still declares enabled IDE hooks - the JSON answers name that tool in `slotsPreservedFor`. The store and the configuration of the user stay without `--purge`; `--purge` takes them away as well, including the local SQLite database of the machine that a remote backend keeps for the request contracts and the commit ledger. |

---

## Configuration File

> [!NOTE]
> **CLI-managed JSON:** Configuration lives at `~/.config/rattorney/config.json` (override directory with `RATTORNEY_CONFIG_DIR`) and user charter rules at `~/.config/rattorney/charter.json`. Legacy TOML files without a JSON replacement are refused loudly; run `rattorney config migrate --apply` to convert them.

### Storage Backends (`store`)

| Backend | Configuration | Behavior |
| :--- | :--- | :--- |
| `local` *(default)* | `store.local_path` or `RATTORNEY_SQLITE_PATH` | Embedded SQLite database at `~/.local/state/rattorney/rattorney.db`; needs no external server or credentials |
| `remote` | `store.remote_url` (`RATTORNEY_REMOTE_URL`), `store.api_token` (`RATTORNEY_API_TOKEN`), optional `store.offline_cache` | Split workstation storage (`SplitStore`): local SQLite keeps session request contracts, approval tokens, and the commit ledger always available offline, while shared work items (`tasks`, `incidents`, `memories`) talk to `rattorney serve` (resolving `@cmoniq/cmoniq-lockodile` URIs on demand, with optional shared offline cache/outbox) |
| `couchdb` | `store.url`, `store.username`, `store.password` | Direct Apache CouchDB backend with MVCC conflict retries and Mango indexes |

### Feature Toggles (`features`)

| Feature | Default | Purpose |
| :--- | :---: | :--- |
| `requests` | `true` | Request contract lifecycle, read budget, and structured reading fields |
| `tasks` | `true` | Task queue, leases/claims, dependencies, verification checklists, and focus steps |
| `incidents` | `true` | Incident tracking, root-cause records, and repair-task links |
| `memories` | `true` | Searchable persistent memories with supersession links |
| `reqcoonLookup` | `true` | Write-time requirement coverage gate on tracked implementation/specification paths (exempting plain `git restore` reverts to index/`HEAD`, and reporting missing governing text hashes explicitly instead of as wording changes), freshness checks, MCP `requirements`/`concepts` schema fields, and the `contract.requirement-search` charter clause — all active only while **both** `reqcoon` is registered and enabled in `~/.config/cmoniq/cmoniq-tools.json` and `reqcoonLookup` is `true` (`SRQ-REQ-081`) |
| `commitGate` | `true` | Tree-bound `pre-commit` approval tokens and repository commit ledger |
| `commitFormat` | `false` | Optional declarative `commit-msg` header syntax and area-prefix gate (requires `commitGate`) |
| `worktrees` | `false` | Linked session worktrees (`rattorney worktree`) and safe landing (`rattorney land`) |
| `pipelineWait` | `false` | Wait for remote pipeline status on a landed commit |
| `documentationWarning` | `false` | Warn after landing behaviour-changing commits without documentation or without updating a touched project's `rizzdeck/` (requires `commitFormat`) |
| `promptProvenance` | `true` | Record prompt origin (`user`, `program`, `unknown`) and source payload fields |

<details>
<summary><strong>Minimal example <code>~/.config/rattorney/config.json</code></strong></summary>

```json
{
  "store": {
    "backend": "local"
  },
  "features": {
    "requests": true,
    "tasks": true,
    "incidents": true,
    "memories": true,
    "reqcoonLookup": true,
    "commitGate": true,
    "commitFormat": false,
    "worktrees": true,
    "pipelineWait": false,
    "documentationWarning": false,
    "promptProvenance": true
  }
}
```

</details>

---

## MCP Server (26 Tools)

`rattorney mcp` runs a JSON-RPC 2.0 stdio server (protocol `2024-11-05`) that filters exposed tools and inactive schema properties (`requirements`/`concepts` when `reqcoon` is not registered/enabled, `reqcoonLookup` is off, or the workspace registers no reqcoon projects; `taskFocus`/`focusStep` without an ability catalog) to match active `features` and workspace capabilities, automatically enforces a required `session` parameter when started with `--require-session`, and derives the published `rizzstructions` `program` tag automatically via `@cmoniq/cmoniq-ide-adapter`'s `detectAgenticIde` across OpenCode, Claude Code, Antigravity, and Codex when `RATTORNEY_PROGRAM` is unset (`SRQ-RAT-139`).

<details>
<summary><strong>All 26 MCP tools by domain</strong></summary>

| Domain | Tools |
| :--- | :--- |
| Request contract (7) | `read_request` (continuing an earlier blocked request in the same session via `continues` concludes it as `superseded` automatically unless an explicit `decisions` entry is supplied, while undecided `judgement-needed` requests stay carried per `SRQ-RAT-126`), `clarify_request`, `validate_request` (single item or batch `validations[]`, where entries for the same request are joined into one validation and entries that disagree are refused; `expected-result` optional), `list_session_requests`, `get_request_thread`, `list_open_requests`, `close_requests`. The answer to the last missing validation of a message and to a blocking question also names what the reply to the developer has to contain: the requests with their results, the open questions, the earlier requests settled since the message arrived, and the closing state; after a chat note it names only the settled requests. `rattorney request` prints the same text in `message` |
| Worktree &amp; focus (2) | `create_session_worktree` (exposed when `worktrees` is enabled or `.rattorney/worktree.json` exists), `focus_work` (exposed once via `focusWorkOwner === "rattorney"` when `cmoniq-tools.json` exists and an ability catalog or native IDE skill fallback resolves via `resolveAbilityCatalog`; accepts `profile`, `abilities`, or `none: true` — omitting `profile` from the `focus_work` and `read_request.focus` MCP schemas and `focusWorkDescription` when the catalog defines no focus profiles — and preserves active `target:*` project handbooks unless a replacement `target:*` or `none: true` is passed; `requests` alone names the current request and keeps the abilities, an id that is no open request of the session is refused (`:` and `.` in its time part are read as `-` and logged), and the multi-request prompt stays silent while unfocused; `read_request` accepts optional `focus`, and a reading without one keeps the project handbooks and craft domains of a focus whose requests are all closed; enforced at write time on unfocused open requests while exempting scratch `/tmp`-only shell writes outside the workspace/cwd and read-only `oxlint`/`biome`/`eslint` checks) |
| Tasks (9) | `create_task`, `list_tasks`, `list_ready_tasks`, `get_task`, `get_task_history`, `claim_task`, `release_task`, `update_task`, `close_task` |
| Incidents (4) | `report_incident`, `list_incidents`, `get_incident`, `update_incident` |
| Memories (4) | `add_memory`, `list_memories`, `get_memory`, `search_memories` |

</details>

---

## Git Hooks & Commit Approval Ledger

`rattorney hook install --local` installs `pre-commit`, `pre-merge-commit`, `post-commit`, `pre-push`, and (when `--commit-msg` or `commitFormat` is enabled) `commit-msg`:

- **Display-only secret masking:** `rattorney commit show` masks secret-shaped values in rendered diffs as `[REDACTED]` (via the shared redaction rules of `@cmoniq/cmoniq-logging`) and prints a `=== WARNING: secret-shaped values masked ===` section whenever masking occurred so reviewers inspect the underlying files before approving. Masking is strictly display-only and never modifies working tree files, the Git index, or the unmasked tree hash bound by `rattorney commit approve`.
- **Tree-bound approvals:** `rattorney commit approve` binds an approval token to the exact staged git tree SHA inside the worktree's gitdir. Modifying a staged file invalidates the token until re-approved.
- **Repository ledger:** `post-commit` and `rattorney commit attest` record each approved commit SHA and tree SHA in the ledger; `pre-push` and `rattorney land` verify that every commit being pushed or landed is present in the ledger.
- **Fail semantics:** Commit, merge, and push gates fail closed when the store is unreachable (owner manual commits can still proceed with a warning); live cross-session scope warnings fail open.

---

## Session Worktrees & Cleanup Janitor

Session worktrees are created under `.worktrees/<slug>` on branch `session/<slug>` when a worktree-enabled repository records a session's first prompt. Unneeded worktrees are reclaimed automatically and safely:

- **Primary-checkout write guard (`SRQ-RAT-075`):** When `.rattorney/worktree.json` is declared, the primary-checkout guard defaults to `block` (overridable via `RATTORNEY_GUARD_CHECKOUT`), refusing writes and mutating or opaque shell commands targeting the primary checkout while naming the session worktree (or `create_session_worktree`), additionally naming `rattorney primary realign` whenever the blocked command runs `git reset`, and permitting targeted recovery of the session's own linked worktree `<primaryRoot>/.git/worktrees/<own-worktree>/index.lock` (while keeping the primary checkout's `.git/index.lock` and sibling worktrees blocked); internal status and land probes pass `--no-optional-locks` to avoid creating transient index locks.
- **Automatic `session.end` reclamation & clean turn-start refresh:** On `session.end` for hook-per-process IDEs (Antigravity `Stop`, Claude Code `SessionEnd`, Codex `SessionEnd`), rattorney reclaims the session's linked worktree immediately if it is clean, holds no unlanded commits, has no active task claim or live process inside it, and is either untouched or landed. A subsequent prompt transparently creates a fresh worktree off `origin/main` (when present; `rattorney worktree create` also defaults to `origin/main` unless `--from` is passed), and an existing clean zero-ahead `session/*` worktree fast-forwards automatically onto `origin/main` (or `main`) on turn start or reopen without losing reclaimability. OpenCode reclamation stays in `ide-adapter` so the session moves back to the primary checkout before removal.
- **Git-backed write tracking in dedicated worktrees:** After a tool call in a dedicated session worktree, `rattorney` records written paths and publishes `lastWrite` from `@cmoniq/cmoniq-ide-adapter`'s Git before/after `changedPaths` diff (tracking scripts and `git apply` accurately without ghost shell tokens, while keeping static `write-detect` parsing as fallback in shared checkouts).
- **Cross-worktree overlap & upstream drift advisories:** Alongside open-request scope checks, linked worktrees emit non-blocking advisories when a write targets a file modified by committed-but-unlanded commits on a sibling linked worktree or when `origin/main` (or `main`) has modified files touched on the current branch since branching.
- **Serialized landing lock, dry-run exit codes, conflict recovery, conditional `after_rebase`, & unlocked `after_unlocked` hooks:** `rattorney land --dry-run` runs preflight, backup-ref recovery, commit-header, and ledger checks without acquiring the lock or modifying git state: when all checks pass it exits `0` and lists the commits that would land, and when any check fails it reports every problem with its resolving command and exits `1` (both in text mode and with `--json`, preserving all JSON fields). Every non-dry-run `rattorney land` acquires a repo-wide advisory lock (`<git-common-dir>/rattorney-land.lock`, reclaiming dead same-host PID locks and refusing loudly with the holder PID on timeout) across fetch, preflight, rebase, conditional `after_rebase` hooks, publish, primary checkout sync, in-lock `land.after` hooks, and worktree cleanup, releasing the lock before running optional `land.after_unlocked` hooks (with the same landing environment, primary-sync skip rule, and non-fatal warning reporting) and optional `pipelineWait` so concurrent landings do not queue behind slow or network steps. After resolving a rebase conflict manually via `git rebase <upstream>`, re-running `rattorney land` automatically verifies the rebase against the approved `refs/land-backup/<branch>` tip, carries ledger attribution forward to the rebased commits, and clears the backup ref on success. Repository hooks in `.rattorney/land.json` also support optional `after_rebase` commands that run after rebase and before push **only** when the base commit actually moved (failing refuses the push while keeping `refs/land-backup/<branch>` intact for fixing or `git reset --hard`). When a repository has a configured remote (`origin`), `rattorney land` always pushes to that remote and fails loudly (exit `1`, without modifying local `main`) if the remote cannot be reached — keeping unpushed commits safely on the session branch (follow-up sessions stack with `rattorney worktree create ... --from <branch>`). Repositories without any configured remote land on the local base branch automatically. All landings write unified `refs/landed/<branch>/<time>` marks. After a confirmed remote push, primary checkout synchronization acquires `rattorney-primary-sync.lock`, retries transient `index.lock` contention, automatically runs lossless `realignPrimaryCheckout` when local `main` holds only upstream-equivalent commits, and skips `land.after` / `land.after_unlocked` hooks with an explicit warning if the primary checkout still cannot advance (preventing stale rebuilds). After landing, `rattorney land` also emits non-blocking warnings when tasks referenced by landed commits (`{t-xxxxxx}`) or still claimed by the landing session remain `open`/`ongoing` (naming their `rattorney task verify` / `close` way-out commands), suggests recording a handover note (`rattorney task note <id> --kind handoff --text "<next steps>"`) and starting a fresh session whenever at least one commit lands, and `rattorney incident update --status resolved` likewise warns when linked remediation tasks remain `open`, `ongoing`, or `blocked`.
- **Quiet default task listings, canonical task classification, structured handoffs & read-only ongoing view:** `rattorney task list` and MCP `list_tasks` omit machine-generated `audit-plans` tasks by default unless `--chain` / `chain` or `--all` / `includeAll` is given, while `rattorney task ready` and `list_ready_tasks` stay unfiltered so batch schedulers and agents see all ready work. Every task listing, `task show` / `get_task`, `/supervise/tasks`, and `rattorney ui` derives a single canonical `effectiveStatus` (`blocked`, `ongoing`, `open`, `waiting`, `backlog`, `closed`) and `holdReasons` (`manual-block`, `deadlocked-predecessor`, `blocked-predecessor`, `vetoed`, `predecessors`, `quota-window`, `stale-lease`, `wake-up`, `handoff-wait`, `human-handoff`) across the transitive `blockedBy` closure so dependency-waiting, quota-waiting, and future-dated handoff tasks (`waiting`) and deadlocked/upstream-blocked/vetoed/due-human-handoff tasks (`blocked`) never appear as actionable `open` work, while expired-lease `ongoing` tasks stay visible in `ongoing` with `stale-lease` (filterable via `--effective`, `effectiveStatus`, and `?effective=`, plus `--handoff-to`/`handoffTo` and `--host`/`host` for structured handoffs under `SRQ-RAT-210`/`SRQ-RAT-211`). `GET /read/ongoing` includes reduced unfinished non-`audit-plans` tasks (`open`, `ongoing`, `blocked` -> `{ id, project, status, requirements }` without titles, bodies, or notes) alongside active requests so `reqcoon` can check incomplete-SRQ tracking read-only.
- **Unified janitor (`rattorney worktree clean`):** Dry run by default; pass `--apply` to remove safe worktrees, `--untouched-age <seconds>` (default `3600`) to set the inactivity threshold (computed from non-refresh reflog activity so automatic fast-forward refreshes onto `main`/`origin/main` do not reset idle age; a worktree whose session did something within that threshold stays, even after its landing), `--attention-age <seconds>` (default `21600`) to report stale protected dirty, unlanded, or process-pinned worktrees (`stale-dirty`, `stale-unlanded`, `stale-process`) in `needsAttention`, `--fail-on-attention` to exit non-zero when `needsAttention` is non-empty, `--path <dir>` to scope to one worktree, and `--json` for machine-readable output. Every message and every tool call of a session leaves a sign of life in `$XDG_STATE_HOME/rattorney/session-activity/`, and the end of the session removes it. Each run logs a structured `rattorney.worktree.cleaned` event via `cmon-logging`.
  - **Safe removal categories:** (1) `landed` worktrees carrying a matching `refs/landed/<branch>/` mark whose `HEAD` is in `origin/main` (or `main` on local-only repositories without a remote), (2) `merged-in-base` clean `session/*` worktrees past `--untouched-age` whose `HEAD` is already an ancestor of `origin/main`/`main` or has zero patch-unique commits (`git cherry <base> HEAD`), (3) `untouched` `session/*` worktrees whose `HEAD` is in `main`/`origin/main` with only creation/reset/fast-forward reflog entries past `--untouched-age`, and (4) clean zero-commit `empty-taskybara` (`session/taskybara-*`) worktrees past `--untouched-age`.
  - **Safety invariants:** Always preserves dirty trees, unlanded commits, active task claims, live processes (`/proc/<pid>/cwd`), in-progress git operations, locked/detached/current/`main` checkouts, and entries whose parent directory is missing or read-only (preventing IDE sandboxes from pruning live host worktrees). Removes worktrees atomically (rename the directory aside into `.worktrees/.trash/` - beside the worktree when it does not live under `.worktrees/` -, prune only that worktree's git admin entry, delete branches/marks with compare-and-swap `git update-ref -d`, then remove the staged tree), and recovers any broken/prunable directory missing `.git` cleanly from `origin/main` (when available) on recreation while preserving unlanded branch commits.

---

## Task Overview Web UI (`rattorney ui`)

`rattorney ui [--host <host>] [--port <port>] [--no-open]` starts a loopback-only task overview web UI (default `http://127.0.0.1:4175/`):

- **UC-aligned Workspaces:** Top-level navigation groups the cockpit around 5 daily operator workflows instead of flat format tabs:
  - `Live` (`GET /api/requests`, `GET /api/requests/stream` SSE, `GET /api/sessions/:sessionId`, and CSRF-protected `POST /api/launch/session`): live request radar with an interactive 7-stage lifecycle pipeline (`Reading → Working → Question → Blocked → Unvalidated → Judgement → Validated`), attention badge in the topbar, session-grouped cardstock request tickets surfacing inherited tags from linked tasks/incidents, one-click `Load session` controls that inspect the full chronological session timeline in the detail drawer, and `Resume in <IDE>` buttons that attach/resume the session in a terminal IDE (`opencode --session`, `claude --resume`, `agy --conversation`, `codex resume`).
  - `Tasks`: active task triage & IDE launch dispatch with inline `Cards` (`Tickets`), `Board` (5 effective lanes: `Blocked`, `Ongoing`, `Open`, `Waiting`, `Backlog`), and `Table` format switching, effective-status KPI tiles and `?effective=` filters surfacing `veto`, `Lease expired`, deadlocked/upstream-blocked, and wake-up signals, a URL-persisted `Flat / Project / Tag` grouping switcher (`?group=project` / `?group=tag`) with collapsible per-project or per-tag sections (horizontal swimlanes on `Board`, collapsible rows on `Table`, and `Expand all` / `Collapse all` controls — also supported on `Closed`, `Incidents`, and `Flat / Tag` on `Memories`), tag chips, and collapsible advanced filters including `?tag=`.
  - `Delivery`: multi-step `Chains` (topological stages + special-chain cards for `batch-delivery`, `project-maintenance`, `deferred`, and `audit-plans`), `Planned` batch run windows, `Closed` deliveries with cycle times, and `Analytics` (`GET /api/analytics`).
  - `Incidents` (`GET /api/incidents`) & `Memories` (`GET /api/memories`): read-only incident and dated knowledge ledgers rendered with the same canonical multi-ply cardstock ticket (`lc-card-ticket`) look and shared right-hand detail drawer as tasks.
- **quotapus slide-over panel (`GET /api/quotapus`):** A flush right-edge `.lc-drawer-tab` pull-tab carrying the official `quotapus.svg` brandmark slides out a full-height edge-attached quotapus panel built from non-ticket capacity primitives: a top `lc-explain-box` routing verdict with primary `Launch` CTA, a unified `lc-panel` + `lc-table` subscription pool ledger pairing side-by-side 5-hour burst and weekly `lc-progress` meters, reset countdowns, observed vs target burn-rate telemetry, projected unused/depletion forecasts, and exhausted pool windows from `/limits`, plus collapsed `lc-fact-list` gateway diagnostics.
- **Storage backend topology indicator (`GET /api/backend`) & delta-synced UI cache:** The top bar's unified `Sync` menu exposes a live status indicator for the active storage topology (`local` SQLite, `split` local SQLite + remote board + optional offline cache, direct `couchdb`, or `memory`) with a collapsible **Storage Backends** panel showing record ownership, sanitized endpoints, live upstream health, config source, offline-cache degradation, queued writes, and an inline parked-conflict inspector naming conflicted records and exact `rattorney conflict resolve` commands. For network-backed stores, the UI hydrates once from `snapshot.db` (or status-indexed initial pulls), stays fresh via incremental `_changes` deltas (`changesSince`) or active-status + targeted `ids` diffs without blocking requests on full-database scans, serves gzip-compressed JSON, and resolves single-task detail and IDE launches via direct `getTask`.
- **Federated cockpit deep-linking:** Reads sibling tool `uiUrl` entries from `~/.config/cmoniq/cmoniq-tools.json` to link claiming sessions (`/#session=<id>`), project handbooks (`/#target=<project>`), and craft domains (`/#domain=<id>`) to `rizzstructions` Studio, and linked requirements (`/#project=<p>&node=<id>`) to `reqcoon` Cockpit.
- **Store read-only + two-step CSRF-protected Launch Composer (`GET /api/launch/options`, `POST /api/launch`):** The task store remains strictly read-only (all task and launch-options routes reject non-`GET`/`HEAD` with `405`). Active task cards, table rows, and the task detail drawer expose deliberate selection toggles that queue 1 or more tasks (up to 10) into a persistent bottom Launch Dock and slide-up **Launch Session Composer**. `GET /api/launch/options` discovers available IDE model catalogs (`opencode models`, `agy models`, `~/.codex/config.toml`, curated Claude Code aliases, and optional `ui.launch.ides.<id>.models` overrides) and reads live `quotapus` subscription advice (`GET /v1/advise` + `GET /v1/models`, resolving `RATTORNEY_QUOTAPUS_URL` → `QUOTAPUS_REMOTE_URL` → optional `~/.config/quotapus/remote.env` → `http://127.0.0.1:8791`, with `install_systemd_unit.sh` also loading `EnvironmentFile=-%h/.config/quotapus/remote.env`, and degrading cleanly when offline) to surface ranked weekly/5h headroom, burn-rate pace, top-advised IDE+model highlighting, and exhausted-pool warnings. Users select the target IDE (`opencode`, `claude-code`, `antigravity`, `codex`), model (or custom tag), reasoning effort, execution mode, optional extra instructions, and can edit the live combined prompt preview before launching. `POST /api/launch` enforces loopback `Host`/`Origin`/`Sec-Fetch-Site` checks plus a per-server `X-CSRF-Token` and spawns the interactive terminal session using argv-only spawning in the primary task's worktree, configured project path, `.reqcoon` manifest repo root, or matching standalone git repository / workspace subfolder (supporting Linux terminals, macOS terminals including built-in `Terminal.app`, and Windows Terminal `wt`, and keeping every launched window open until Enter on both exit `0` and non-zero exits). Optional overrides (`terminal`, `workspace_root`, `default_cwd`, `projects`, `ides`, or `enabled: false`) live under `ui.launch` in `~/.config/rattorney/config.json`.

---

## Context Landmarks & Compaction Markers

rattorney emits structured context landmarks for six events (`rattorney.message`, `rattorney.decision`, `rattorney.request`, `rattorney.question`, `rattorney.validation`, `rattorney.commit`) and wraps single-task snapshots in `rattorney.task` section anchors so context-pruning proxies such as `squirrelevant` can drop superseded task reads without losing history.

---

## Build & Test (From Source)

Requires **Node.js >= 22**.

```bash
npm install
npm run build      # compile TypeScript and stamp build identity
npm run typecheck  # tsc --noEmit
npm test           # full unit, store, hook, CLI, MCP, and E2E suite
```

### Four-Ears Quality Evaluation

`scripts/evaluate_four_ears.mjs` scores recorded readings from the configured rattorney store on anti-duplication uniqueness (cross-ear token overlap, leading/mid-sentence appeal-in-`facts`, choice-expanded `facts`, desire-led `self-disclosure`, desire/filler `mood.sentiment`, word-bounded missed tone/disclosure cues, and taskybara/notification/cross-session program-origin leaks) and optionally runs a 5-dimension LLM-as-a-judge rubric over a stratified sample:

```bash
node scripts/evaluate_four_ears.mjs --since 2026-12-21 --output baseline.json
node scripts/evaluate_four_ears.mjs --since 2026-12-22 --compare baseline.json --judge claude --sample 10
```

Pass `--judge claude` (invokes headless `claude -p` with hooks and tools disabled), `--judge opencode`, or `--judge cmd --judge-cmd "<command>"`, plus `--ide`, `--limit`, or `--json` for machine-readable output.

<!-- generated: public-kit.docs-footer -->
---

<p align="center">
  <a href="quickstart.md">&larr; Back to Quickstart</a> &nbsp;&middot;&nbsp; <a href="../README.md">README</a>
  <br /><br />
  <img src="../assets/cmoniq-wordmark.svg" alt="Cmoniq" height="20" />
</p>
<!-- /generated -->
