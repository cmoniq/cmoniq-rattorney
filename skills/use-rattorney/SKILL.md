---
name: "use-rattorney"
description: "Use rattorney - the request-contract attorney - for its configuration, its charter, its store and the index of its skills."
license: "Apache-2.0"
---

# Using `rattorney`

## What rattorney does

`rattorney` keeps the work of an agent bound to what the developer asked for. Its rules live in the
charter of the user; the skills of this tool show the commands. For machine-readable output, use
the flag shown for each command (`--json` or `--as-json`).

The configuration of the user is `config.json` in the config folder of `rattorney`
(`~/.config/rattorney/` by default). Check which features are enabled before relying on them.

```bash
rattorney config show --json        # the store, the features and where the file lives
```

## The skills of this tool

- **`use-request-contract`** - record the reading of a message before the work, ask the blocking questions, and validate every request with evidence before the answer.

- **`commit-approval`** - a commit lands only when its approval covers the exact tree and paths; the hooks refuse the rest.

- **`manage-tasks`** - the queue of the work: claim a task, record every check with its evidence, close it when the checklist holds.

- **`manage-incidents`** - open an incident with its evidence and move it on until it is resolved.

- **`memorize-information`** and **`remember-information`** - keep a lesson, a decision or a fact for the sessions that come after, and find it again before the work.

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.

## The configuration

```bash
rattorney config show [--json]
rattorney config set <store.key> <value> [--json]       # one value of the store
rattorney config feature <name> <true|false> [--json]   # one feature on or off
rattorney config migrate [--apply] [--repo <dir>] [--json]
```

A feature that is off is refused by its command with the way to turn it on. Turn a feature on only
when the developer asks for it.

## Diagnostics

```bash
rattorney charter show              # the rules in use
rattorney charter render --short    # the rules, one line each
rattorney charter audit             # rules that no gate enforces
rattorney store health              # whether the store answers
rattorney skills check [--json]     # whether the skills of the IDE match the configuration
```
