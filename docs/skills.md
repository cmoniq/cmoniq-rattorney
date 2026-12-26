# The skills of rattorney

The usage skills of rattorney are compiled, not written by hand. The rizzdeck of the project is
their one source, and `@cmoniq/cmoniq-rizzler` compiles it against the configuration of the
machine. A feature that is off has no skill and no line in another skill, so an agent never reads
an instruction for a command that refuses it (SRQ-RAT-155).

## The rizzdeck

`rizzdeck/rizzdeck.json` names the skills, the conditions, the reminders and the conditional
instruction; `rizzdeck/slices/` holds the texts of the skills and `rizzdeck/files/` the full forms
of the prompts. A text is written once and named by every skill that needs it - the three texts
of the store, for example, are named by every skill that keeps records.

| Skill | Compiled when | What it carries |
|---|---|---|
| `use-rattorney` | always | what rattorney does, the index of the active skills, the agent tools of the IDE, the store, the offline replay, the configuration and the diagnostics |
| `use-request-contract` | `features.requests` | the reading, the blocking questions, the validation and the records; the requirement lookup when `reqcoonLookup` is on and reqcoon is registered |
| `commit-approval` | `features.commitGate` | the approval of a commit (the validation with `requests`, `rattorney commit approve` without), the rules of a commit, the ledger, the closed gate or the offline approval of a remote store, the declared header with `commitFormat`, the hooks |
| `worktree-and-land` | `features.worktrees` | the linked worktree, the landing, the offline landing |
| `manage-tasks` | `features.tasks` | the commands, the rules of the checklist and the predecessors, the claim that a request inherits with `requests`, the batch tasks when quotapus is registered |
| `manage-incidents` | `features.incidents` | the commands and the repair task with `tasks` |
| `memorize-information` | `features.memories` | keeping a memory and importing a corpus |
| `remember-information` | `features.memories` | finding a memory before the work and exporting the memories |

The context of a compilation is the features, the backend and the offline cache of the store -
never an address, a user or a token -, the tools of the registry of the machine, and the IDE.

The surface of an IDE is derived from its wiring, not from a fixed table (`ideSurface` of
`src/skills/deck.ts`, on `mcpServerWired` of `@cmoniq/cmoniq-ide-adapter`):

| IDE | Surface | What the skills name |
|---|---|---|
| OpenCode | `tools+cli` | the commands and the tools of the plugin, always |
| Antigravity | `tools+cli` when `~/.gemini/config/mcp_config.json` names the MCP server `rattorney`, else `cli` | with the server: the commands and the tools of the MCP server, with the conversation as the session; without it: the commands only |
| Claude Code | `tools+cli` when `~/.claude.json` names the MCP server `rattorney`, else `cli` | with the server: the commands and the tools of the MCP server; without it: the commands only |
| Codex | `tools+cli` when `~/.codex/config.toml` holds the table `[mcp_servers.rattorney]`, else `cli` | with the server: the commands and the tools of the MCP server; without it: the commands only |

A configuration that is missing, unreadable or not valid JSON wires nothing: an IDE without the
server of rattorney is never told to call a tool it does not have.

The three reminders (precise changes, task management, memorization), the
reminder of the worktrees and the instruction of the commit header are delivered by rizzstructions
as prompts; in a standalone skill each one is folded into the section of its feature. Precise changes,
memorization and the worktrees arrive when the reading of a request is recorded, and task management
arrives with the first call that claims, creates or closes a task. rizzstructions itself asks for the
reading of a new message, and names the whole request contract with it.

## Who writes the skills

The registry of the tools of the machine (`~/.config/cmoniq/cmoniq-tools.json`) decides it
(SRQ-RAT-156):

| `tools.rattorney.governedBy` | Who writes the skills |
|---|---|
| `"rizzstructions"` | rizzstructions, through its playbook. rattorney writes and removes no file in a skill folder; `rattorney skills sync` is refused. |
| `"self"` | rattorney. `rattorney skills sync` writes the skills into the skill folders of the IDEs, and every `rattorney config set` and `config feature` writes them again. |
| not named | rizzstructions when it is registered, rattorney otherwise. A change of the configuration writes no skill until the registry names `"self"` - the first `rattorney skills sync` does. |

rattorney records the folder of its rizzdeck and its config file in its entry of the registry on
every change of its configuration and on every `rattorney skills check` and `rattorney skills
render`, so rizzstructions can compile the skills of a tool it governs.

```bash
rattorney skills sync   [--ide auto|none|opencode|claude-code|antigravity|codex] [--dry-run] [--json]
rattorney skills check  [--ide <ides>] [--json]      # exit 1 when a skill is missing, outdated or stale
rattorney skills render [--ide <ide>] [--skill <id>] [--json]   # the compiled skills, nothing written
```

The skill folders are the ones the IDEs read: `<OpenCode config>/skills`, `~/.claude/skills`,
`~/.gemini/config/skills` and `~/.agents/skills` (the folder of Codex) (`skillAreaDir` of
`@cmoniq/cmoniq-ide-adapter`). A delivery records the rizzdeck, the config file and the exact
path of every skill in the entry of rattorney, and it removes only the paths it recorded itself
that the configuration no longer compiles - a skill of the user in the same folder stays.

## The published build ships the rizzdeck

`08_devOps_projects/lib/publish_build.mjs` copies `dist/src` into `dist/build-<fingerprint>/src`
and the `rizzdeck/` folder of the project beside it. The fingerprint covers the files of the
rizzdeck, so a build that compiles to a different text is a build of its own, and rattorney finds
the rizzdeck of the build it runs from.
