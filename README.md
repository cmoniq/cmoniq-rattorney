# request-contract-attorney (`rattorney`)

MIT-licensed standalone package that fuses the **Request Contract** process, the **Commit Approval Gate**, and **User Charter** management on top of **Apache CouchDB**.

Works both **standalone** (CLI + generic git hooks + agent skill for any coding agent or human) and through **thin harness adapters** (OpenCode V2 adapter included).

## Architecture

| Layer | Location | Responsibility |
|-------|----------|----------------|
| Core Engine | `src/core/` | 1:n message/request model, phase state machine, 7 operations, write detection, cross-session scope checks |
| Work Engine | `src/core/work-engine.ts` | The tasks and the incidents: the predecessors, the claim, the checklist, the history - the rules that every interface refuses alike |
| Charter & Config | `src/charter/` | JSON user charter (`~/.config/rattorney/charter.json`) merging onto MIT `"Simon's charter"`, individual `features` toggles (`requests`, `tasks`, `incidents`, `memories`, `reqcoonLookup`, `commitGate`, `commitFormat`, `worktrees`, `documentationWarning`, `promptProvenance`), validator, auditor, renderer, and the migration of the legacy TOML files |
| Store | `src/store/` | `CouchDBStore` (native Node `fetch` over HTTP+JSON, Mango indexes, MVCC retries, schema guard) + `MemoryStore` for tests + `RemoteHttpStore` for a client of the HTTP service |
| Git Hooks | `src/hooks/git.ts`, `src/hooks/commit-msg.ts`, `hooks/` | `pre-commit`, `pre-merge-commit`, `post-commit`, `pre-push`, and optional declarative `commit-msg`; per-worktree approval tokens & repo-wide commit ledger |
| CLI | `src/cli/main.ts` (`rattorney`) | `request`, `task`, `incident`, `memory`, `commit`, `hook`, `config`, `charter`, `store`, `skills`, `mcp`, `serve`, `sync`, `reqflect` commands |
| MCP Server | `src/adapters/mcp-server.ts` | JSON-RPC 2.0 on stdio: 23 tools - the request contract, the work, the memories |
| Harness Adapter | `src/adapters/opencode.ts` | Thin OpenCode V2 adapter exposing 23 tools, gates, and TUI footer status |
| Skills | `rizzdeck/`, `src/skills/` | The rizzdeck the usage skills are compiled from - one skill per feature, only the ones that are on - and `rattorney skills sync|check|render` |

### Design Invariants
- **Single source of truth (D9, D10, D12, revised D13):** CouchDB, on the board since 2026-11-29. The workstation's client talks to the `rattorney` service on the board as a remote store (`[store].backend = "remote"`); the service is the only one that speaks to the database. No custom daemon and no duplicate committed JSON files.
- **Failure semantics (D14):**
  - Commit, merge, and push approval gates **fail closed** when CouchDB is unreachable -
    except the owner's own commit, which needs no token and goes through with a warning.
  - Cross-session scope checks and live request-contract gates **fail open with a warning**.
- **Clean boundaries:** Contains only Request Contract + Commit Gate + Scope Rule + Charter + CLI + Skill + Thin Adapter. Excludes `write-guard`, `project-handbooks`, `instruction-reminders`, and unrelated skills.
- **No lost update in the record of a session:** the writers of a record run one after the other inside the client, and the record is written under the revision it was read at - the store refuses the write of a writer that read it first, and that writer merges its change into the fresh record. The paths of a parallel batch of write calls therefore all reach the approval of the commit.

## The requirement binding

A reading may name the requirements that govern the work. The field `requirements` holds one
entry per project of reqcoon — the project id and the identifiers of that project that apply
(`prqs`, `ucs`, `srqs`):

```json
"requirements": [{ "project": "rattorney", "srqs": ["SRQ-RAT-015"] }]
```

The engine normalises the identifiers when the reading is recorded (upper case, the prefix of
their kind), drops the entries that name nothing, and refuses a citation whose identifier does
not carry the prefix of its kind. The field is optional: a reading without it is a reading of
before, and the schema version of the record does not move for a field that may be absent.

**The requirement context.** Every request of a reading carries a *requirement context*: the
searches of the turn with their match counts, the governing requirement ids with the text hash
each requirement had, the ontology concepts of the work and the source the context comes from —
`search` (the searches of the turn), `task` (the context of the task the request belongs to) or
`continued` (the context of the request that this request continues). A task carries the same
context; a search under a claimed task replaces it, and the context that was replaced stays in
the history of the task.

**The gate.** In a workspace whose requirements are registered in reqcoon — the tree holds a
`.reqcoon/projects/` with a manifest per project — the attorney refuses a reading that raises a
task until the agent has asked reqcoon for the requirements of the turn
(`reqcoon search`, then `reqcoon show <ID> --chain --tests`) — or until the request carries a
fresh requirement context that it inherits from its task or from the request it continues. The
gate runs after the link is resolved, so the task of the request is known when the context is
inherited. A context is fresh when every governing requirement still carries in reqcoon the text
hash the context recorded; a stale context is refused and the refusal names every requirement
whose wording changed, with the command that shows it. When reqcoon does not answer the hashes,
the reading is let through, and the log names the requests whose context could not be checked. A
chat message and a workspace without registered requirements pass without a search, and a search
that found nothing that governs the work is an answer. The searches live in the turn of their
session: the search of another session never satisfies the gate.

**The task binding.** A task may name the requirements that govern it: `create_task` and
`update_task` take the plain ids (`requirements`), and the CLI takes them as
`--requirements <id1,id2>`. The attorney resolves the ids against the projects of the workspace
and records the text hash of every requirement in the requirement context of the task.

**The read budget.** The OpenCode adapter counts the calls that change nothing — the reads —
between the message of the agent and the reading of that message. A call counts when the write
detection judges it a read; the tools of the request, of the containers and of the memories, and
the context tools of the write gate, are exempt, and so is the requirement search
(`reqcoon search`, `reqcoon show`): it is part of the reading, and a budget that charged it
would lock the agent out of the reading it asks for. The budget is the number of the charter clause
`contract.reads-before-reading` (four by default), and it is reset with every new message. A
read that comes before the reading asks for the reading and names how many reads are left; the
reads past the limit are refused until the reading is on record. The counting stops as soon as
the reading is recorded, and a store that cannot be reached counts nothing — the budget does
not refuse a session whose store is down.

## What it writes into the context

rattorney marks six events in a session. A landmark identifies a message, request,
decision, question, validation or commit. When a request continues an earlier one,
its landmark refers to the earlier request's landmark.

A task snapshot has one pair of anchors around the whole result. The task ID lets
squirrelevant recognize a later view of the same task. Lists, history, claims and
individual checks have no wrappers. The [context specification](.specify/context.md)
lists the commands and the marks they emit.

Raw CLI and MCP results can include marker lines. For example, `rattorney task show`
wraps its JSON or Markdown, while `rattorney task history` returns the payload directly.
With context control enabled, squirrelevant reads the marks before it removes them
from the tool results forwarded to the model.

## Quick Start (Standalone)

```bash
# 1. Build and link CLI
npm install
npm run build
mkdir -p ~/.local/bin
ln -sf "$(pwd)/dist/src/cli/main.js" ~/.local/bin/rattorney

# 2. Point the client at the board's service.
#    The token is a credential: it lives in the secrets store
#    (02_configs/secrets/board/configs/rattorney-stack/.env), never in a repository.
#    ~/.config/rattorney/config.json:
#      {
#        "store": {
#          "backend": "remote",
#          "remote_url": "http://127.0.0.1:8787",   # a workstation through an SSH tunnel to the board
#          # "remote_url": "http://<board-vpn-address>:8787",  # a workstation with a VPN peer
#          "api_token": "<the token of the board's service>"
#        }
#      }
#    The file is JSON and the CLI writes it: rattorney config set store.remote_url <url>

# 3. Initialize charter, the store, and git hooks
rattorney charter init
rattorney store init
rattorney store health
rattorney hook install        # or --local for one repo

# 4. Run tests (unit + CouchDB + adapter + full E2E invariant)
npm test
```

## CLI Overview

`rattorney request session` and `list_session_requests` return the governing prompt as plain text.
With CLI flags they return a JSON payload containing `session` and ordered `messages`.
Use `--fields` for prompt metadata, `--sources` for its provenance, `--reading` for the recorded
message reading and requests, `--history` for earlier user and unknown prompts, and `--all-origins`
for program prompts from the first displayed message onward. `--full` combines all five. MCP and OpenCode
use the same names as boolean parameters without the leading dashes.

Request writes acknowledge the message and request IDs and states. Readings refuse unknown keys,
missing `requested-action`/`expected-result`, and human-only `self-disclosure` or `mood` fields on
governing prompts with origin `program` (`facts` and `higher-goal` remain allowed). Use `request status`
to inspect the governing record or `request thread` for a request’s decisions.

```bash
# Request contract
rattorney request prompt     --session <id> --text "<prompt>" [--repo <dir>]
rattorney request reading    --session <id> (--json '<json>' | --stdin | --chat "<line>" [--facts ...] [--self-disclosure ...])
rattorney request clarify    --session <id> [--request <id>] (--question "<text>" ... | --json '{"questions":[...]}')
rattorney request validation --session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result "..."] [--evidence "..."] [--paths <a,b>]
rattorney request response   --session <id> --text "<response>"
rattorney request status|open ...
rattorney request session --session <id> [--fields] [--sources] [--reading] [--history] [--all-origins] [--full]
rattorney request thread     --request <id>
rattorney request close      --kind accepted|superseded --ids <id1,id2> [--reason "..."]

# Work: tasks, incidents, memories (see docs/work.md)
rattorney task create|list|ready|show|history|claim|release|update|plan|verify|rename-check|note|edit|close|export
rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>]
rattorney incident open|list|show|update
rattorney memory add|list|show|search|import|export

# Commit approval & optional commit-msg syntax gate
rattorney commit show          [--request <id>] -- <paths...>
rattorney commit approve       [--request <id>] [--session <id>] -- <paths...>
rattorney commit attest [--sha <sha>]
rattorney commit check-ledger  [--sha <sha>]
rattorney hook install         [--local] [--no-seed] [--commit-msg | --no-commit-msg]
rattorney hook commit-msg      (<message-file> | --commit <sha>) [--repo <dir>] [--config <path>] [--force]

# Config, charter & store
rattorney config show [--as-json]
rattorney config set  [--requests true|false] [--tasks true|false] [--incidents true|false] [--memories true|false] [--reqcoon-lookup true|false] [--commit-gate true|false] [--commit-format true|false] [--worktrees true|false] [--documentation-warning true|false] [--prompt-provenance true|false]
rattorney charter init|show|render|audit|validate
rattorney store init|health

# The lifecycle of the tool (the commands of the standard of the public kit)
rattorney init [--yes] [--json]                   install rattorney on the machine; without --yes it names what it would change
rattorney update [--repo <dir>] [--json]          the configurations to the current format, the skills through rizzler again
rattorney doctor [--repo <dir>] [--json]          one entry per check, the command that repairs every check that fails
rattorney uninstall [--repo <dir>] [--purge] [--json]   take rattorney off the machine; the store and the configuration stay without --purge

# Worktrees of a repository & landing of a branch
rattorney worktree bootstrap [path] [--json]     copy the files of the primary checkout into a linked worktree
rattorney worktree create <branch> [--path <dir>] [--from <ref>] [--session <id>] [--json]
rattorney worktree session <id> [--from <ref>] [--json]  create or reattach the linked worktree of a session
rattorney worktree list [--base <branch>] [--json]   list the linked worktrees, their session and their work
rattorney worktree clean [--apply] [--json]      remove the linked worktrees a landing has marked (dry run without --apply)
rattorney land [--base <branch>] [--remote <name>] [--local] [--request <id>] [--session <id>]
                [--dry-run] [--keep-worktree] [--json]

# The primary checkout of a repository
rattorney primary realign [--apply] [--json]     move the local base branch onto the remote base branch (dry run without --apply)

# Interfaces of the tools
rattorney mcp [--repo <dir>] [--session <id>] [--require-session]   JSON-RPC 2.0 stdio MCP server (25 tools: request contract, tasks, incidents, memories, create_session_worktree, focus_work)

# Authenticated HTTP service (in front of the store)
rattorney serve [--host <addr>] [--port <n>] [--base-path <path>]   # needs RATTORNEY_API_TOKEN
rattorney serve [--read-token <token>]                              # optional: a read-only access for reqcoon

# The board and the offline cache
rattorney sync [--dry-run] [--as-json]                # pull the board, replay the queued writes
rattorney conflict list [--as-json]                   # the writes the board refused
rattorney conflict resolve --id <db/document> --keep board|client
```

### Recording requests from a Codex session

Codex shares one server between its chats, so the server cannot know which chat a call
belongs to: a call that names no session would land in the chat that wrote last. The list
of the MCP servers (`02_configs/mcp/servers.json`) therefore gives Codex the strict server,
scoped to the request tools of the session, and the writer of the list puts this table into
`~/.codex/config.toml`:

```toml
[mcp_servers.rattorney]
command = "rattorney"
args = ["mcp", "--require-session"]
enabled_tools = ["read_request", "clarify_request", "validate_request", "list_session_requests", "get_request_thread"]
default_tools_approval_mode = "approve"
```

Check the allowlist with `codex mcp get rattorney --json` and start a fresh chat.
Pass the chat's thread ID as `session` to `read_request` and `validate_request`.
The shared server requires an explicit session for every request of the session, so an
omitted ID cannot select the most recent chat in the checkout.

Verify the same request appears in `rattorney request status --session <thread-id>`.
The server uses the ordinary outbox and the existing approval checks. No extra
sandbox write roots or separate cache are needed.

The commands of the work take the session from the environment (`RATTORNEY_SESSION_ID` or
`OPENCODE_SESSION_ID`), so the claim of a task and the fence around it bind to the session
that runs the command. The full reference of the work - the shape of a task, how a task is
updated and what that update refuses - is in [The work of the attorney](docs/work.md).

The optional read-only access may read the work that is in flight (`GET /read/ongoing`) and
nothing else — no MCP tool, no store operation, no text of a message. Without it the
service behaves exactly as before.

## The batch work

A task that runs in a room of a subscription is marked as batch work: `--batch-model <model>
--room-estimate <share>`. The model may be left out — the configuration decides then, through
the `batch` section of `~/.config/rattorney/config.json`:

```json
{
  "batch": {
    "default_model": "minimax-m3.1-flash",
    "model_rules": [{ "projects": ["quotapus", "taskybara"], "model": "minimax-m3.1-flash" }]
  }
}
```

The model is checked against the models that are served: quotapus first (`GET /v1/models`),
then the registry of the tools of the machine — the models quotapus wrote there the last time
it answered, and the list may be outdated. When neither names the model, the task is marked
and the run warns that the model could not be checked.

The room plan of a batch task is written by quotapus (`rattorney task plan <id> --json
'<plan>'`); its kinds are `windows`, `next-week`, `unknown` and `unconfigured-model`. The
ready list holds a batch task only while a window of its plan includes the moment. The
details are in [The work of the attorney](docs/work.md).

The maintenance of the projects that nobody works on is planned by `rattorney task
maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>]`:
without `--create` the command only prints the plan, with `--create` it writes a task of the
chain `project-maintenance` for every project that waits for a pass - a project that is idle, that
has no open maintenance task and that has a commit since its last closed pass. The plan names
the projects that are worked on as well: those get no pass. The details are in
[The work of the attorney](docs/work.md).

## The release status of a repository

A repository that publishes things knows which of them wait for a release; rattorney does not and
does not need to. The repository names the command that answers the question in
`.rattorney/release.json`, rattorney asks the command, and the command names the tasks:

```json
{ "project": "simon-workbench", "status": { "kind": "command", "command": "node status.mjs --json" } }
```

`rattorney task maintenance` creates the task that the command names - and never a second task
while an open task of the project carries the title. `rattorney land` prints one line per tool
that carries unreleased changes and creates nothing. The rule of the nudge lives in the
repository, because the rule knows the tools: rattorney reads the title, the body and the check
of the task and learns nothing else. The details are in
[The work of the attorney](docs/work.md).

## The warning about a missing documentation

A repository that uses the commit syntax can ask for a warning after every landing: the
commits that change the behaviour of the product and that no documentation commit follows
are named, so that the agent checks whether a page of the documentation is now wrong or
missing. The warning asks for a check, never for a page, and it never changes the result of
the landing.

The feature is off by default and needs the commit format (`commitFormat = true`), because
it reads the headers of the commits:

```bash
rattorney config set --commit-format true --documentation-warning true
```

The repository says in `.rattorney/documentation.json` which kinds of commit change the
behaviour, which prefix marks a commit as documentation, and where its documentation lives:

```json
{
  "kinds": ["FEAT", "CHANGE", "CLEAN", "FIX"],
  "prefix": "%DOC",
  "paths": ["05_documentation/**", "docs/**", "README.md"]
}
```

A repository that declares no such file has no warning. The `documentationWarning` prefix is
the one of the documentation area of the commit format of the repository - keep the two the
same, so that the gate and the landing judge a commit the same way.

## The contract state in the service of rizzstructions

Every entry point of rattorney — the command line, the MCP server and the HTTP service —
publishes the state of the request contract to the service of rizzstructions after every
change of a session: the phase, the requests, the work that is in flight, the paths the
session wrote and the requests that were settled. The state lives in the namespace
`contract` of the session, and it has the shape the conditional instructions of the
contract expect (`ContractOpeningSnapshot`).

The service is found the way every client finds it: the address file of the service in the
state directory names it
(`RIZZSTRUCTIONS_STATE_DIR`, `$XDG_STATE_HOME/rizzstructions`,
`~/.local/state/rizzstructions`). The program the state belongs to is named by
`RATTORNEY_PROGRAM` and is `opencode` by default; `RATTORNEY_CONTRACT_PUBLISH=off` keeps
the publication silent.

The publication never blocks the work: a service that cannot be reached costs the service
the phase of the request and nothing more. A store that fails outside the offline mode
publishes that failure as the state of the namespace, so rizzstructions can tell the agent
and the developer that the contract instructions are missing. The offline mode itself is a
normal state: the snapshot says `offline: true`, and no failure is published.

## The archive of the run

Every run of rattorney writes an archive of its refusals and its warnings: the step that
stopped the work, the cause of the failure and the keys that tie the line to the session, the
task and the request it belongs to (`cmon_session`, `cmon_task`, `cmon_request`). The archive
lives in the state directory of the family (`~/.local/state/cmon-logging/rattorney`), and
`CMON_LOG_DIR` moves it.

The results of a command travel to stdout and never to the archive; the refusals travel to
stderr as they are written, so that the caller reads the same text that the tests read.

Every command of the command line and every tool call of the MCP server writes one outcome
line: the command or the tool, the interface the call came through, the ids of the records
the call wrote, the code it ended with and how long it took. The line belongs to the archive
and stays out of the error output - a command that answered prints nothing but its result.

| Event | Level | When the line is written | Fields |
| --- | --- | --- | --- |
| `rattorney.call.answered` | INFO | a command of the command line or a tool call of the MCP server did what it was asked | `command`, `interface`, `records`, `exit_code`, `duration_ms` |
| `rattorney.call.refused` | ERROR | the command or the tool call refused: the exit code of the command, the error code of the tool call | `command`, `interface`, `records`, `exit_code`, `duration_ms` |
| `rattorney.call.failed` | ERROR | the command or the tool call broke before it could answer | `command`, `interface`, `records`, `exit_code`, `duration_ms` |
| `rattorney.cli.refused` | ERROR | the command line refused a word, an argument or a flag | the cause of the failure |
| `rattorney.task.refused` | ERROR | a task command refused a task, a check or a predecessor | the cause of the failure |
| `rattorney.incident.refused` | ERROR | an incident command refused a write | the cause of the failure |
| `rattorney.memory.refused` | ERROR | a memory command refused a write | the cause of the failure |
| `rattorney.request.refused` | ERROR | a request command refused a reading, a question or a validation | the cause of the failure |
| `rattorney.commit.refused` | ERROR | the commit command refused an approval | the cause of the failure |
| `rattorney.offline.refused` | ERROR | the offline mode refused a write or a sync | the cause of the failure |
| `rattorney.store.refused` | ERROR | the store refused to be initialized or to answer the health probe | the cause of the failure |
| `rattorney.service.refused` | ERROR | the service refused to start | the cause of the failure |
| `rattorney.hook.refused` | ERROR | a git hook refused the commit | the cause of the failure |
| `rattorney.reqflect.refused` | ERROR | reqflect could not be run | the cause of the failure |
| `rattorney.plugin.warned` | WARN | the plugin of the harness warned the session: a guard, or a path that another worktree also touched | the cause of the failure |
| `rattorney.store.init.warned` | WARN | the store could not be opened at the start of the service | the cause of the failure |
| `rattorney.mcp.init.warned` | WARN | the store could not be opened at the start of the MCP server | the cause of the failure |
| `rattorney.mcp.warned` | WARN | the MCP server said something | the cause of the failure |
| `rattorney.service.warned` | WARN | the service said something | the cause of the failure |
| `rattorney.hook.warned` | WARN | a git hook let the commit pass and said why | the cause of the failure |
| `rattorney.requirement.context.unchecked` | WARN | reqcoon did not answer the text hashes, so the requirement context of the reading was not checked | `session`, `requests` |
| `rattorney.reqflect.noted` | INFO | reqflect named the rows that govern the command | — |
| `rattorney.plugin.noted` | INFO | the plugin counted a read before the rattorney reading for the session | — |

## Documentation

- [The work of the attorney](docs/work.md) — the tasks, the incidents, the memories, and how a task is updated
- [The store of the agent's records](docs/couchdb-setup.md)
- [Remote Service and Remote Store](docs/remote-service.md)
- [User Charter Authoring Guide](docs/charter-guide.md)
- [Harness Adapter Contract](docs/harness-adapter.md)
- [The skills of rattorney](docs/skills.md) — the rizzdeck, the skill of every feature, and who writes them
- [The offline mode](docs/offline-mode.md) — the board that is out of reach, and the cache that keeps the work
- [The rizzdeck of the skills](rizzdeck/rizzdeck.json)

## License

MIT — Copyright (c) 2026 Simon. See [LICENSE](LICENSE).
