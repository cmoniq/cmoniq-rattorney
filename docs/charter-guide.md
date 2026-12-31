# User Charter Guide

`request-contract-attorney` ships a default charter — **"Default charter"** (MIT licensed) — covering three sections:
- `scope`
- `request-contract`
- `commit-gate`

## 1. Initialize Your Personal Charter

```bash
rattorney charter init
```

This creates `~/.config/rattorney/charter.json`. Shipped defaults remain active for any clause you do not override.

## 2. Override or Extend Clauses

Match an existing clause `id` to override its wording, `short` summary, or `enabled` flag — or append a brand-new entry to `clauses`:

```json
{
  "schema_version": 1,
  "name": "My Team Charter",
  "author": "Jane Doe",
  "clauses": [
    {
      "id": "contract.validation-with-evidence",
      "text": "Always include the exact test command and exit code in validation evidence."
    },
    {
      "id": "scope.no-unrelated-formatting",
      "section": "scope",
      "title": "No unrelated formatting",
      "short": "Do not reformat untouched lines.",
      "text": "Leave formatting of unrelated lines untouched so diffs stay reviewable."
    }
  ]
}
```

The charter is JSON and the CLI writes it: `rattorney config set` and `rattorney config feature`
change the configuration, and `rattorney charter init` writes the starter charter. A hand-written
`charter.toml` is not read any more — the tool refuses it and names the migration.

## 3. A Clause With A Limit

A clause that counts something carries the number it counts in `limit`. The limit is optional: a
clause without one is unbounded, and its enforcer decides on its own what the number is.

```json
{
  "id": "contract.reads-before-reading",
  "section": "request-contract",
  "title": "Reads Before The Reading",
  "short": "Record the reading before the reads.",
  "text": "Record the reading of the message before you read the repository.",
  "enforced_by": "gate.read-budget",
  "limit": 4
}
```

The default charter ships the clause `contract.reads-before-reading` with `limit = 0` (no
pre-reading read limit by default; an actionable reading remains required before the first
consequential change via `gate.reading`) and the enforcer `gate.read-budget`. A developer may
override the clause in their home charter with a positive `limit` (for example `limit: 4`): when
set, `ide-adapter` counts reads before the reading, attaches a warning on allowed reads, and
refuses reads past the limit only after at least one warning notice reached a confirmed host
handoff boundary (imposing no read limit on hosts that cannot carry `attach`, such as
Antigravity). A requirement search is part of the reading, not a read: it is never counted and
never refused. A clause of the home charter with the same `id` replaces the wording and the limit
of the shipped one; the clause keeps its identity either way.

## 4. Validate, Audit, and Render

```bash
rattorney charter validate                 # check the JSON syntax, the schema version, and duplicate ids
rattorney charter audit                    # flag unenforced habits, unknown enforcers, or disabled enforced clauses
rattorney charter show                     # inspect merged effective charter as JSON
rattorney charter render                   # render full Markdown charter
rattorney charter render --short           # render compact bullets
rattorney charter render --section scope   # filter by section
```

`rattorney charter audit` explicitly distinguishes mechanically enforced clauses (`enforced_by` pointing to a real gate or hook) from habit-only clauses so you always know which rules are enforced by code versus prose.

## 5. Modular Feature Toggles

Every major `rattorney` capability can be toggled individually in `~/.config/rattorney/config.json` or `charter.json` under `features` (there are no bundled packs):

```json
{
  "features": {
    "requests": true,
    "tasks": true,
    "incidents": true,
    "memories": true,
    "reqcoonLookup": true,
    "commitGate": true,
    "commitFormat": false,
    "worktrees": false
  }
}
```

Manage toggles from the CLI without editing the file by hand:

```bash
rattorney config show --json
rattorney config set --reqcoon-lookup false --incidents false
rattorney config set --commit-format true
rattorney config feature worktrees true
```

- Disabling a feature hides its CLI/MCP/IDE tools and omits its clauses from the active charter so `rattorney charter audit` stays clean.
- The `contract.requirement-search` clause is included in the active charter only while `reqcoon` is registered and enabled in `~/.config/cmoniq/cmoniq-tools.json` (and `reqcoonLookup = true`).
- Read-budget enforcement and 4-ears reading fields stay active whenever `requests = true`.
- Enabling `commitFormat = true` while `commitGate = false` is refused.

## 6. Optional Declarative `commit-msg` Gate

Core `rattorney` commit approvals and ledger tracking work with any commit message style. To also enforce repository-specific commit header syntax or path-area prefixes (`commitFormat = true`), install hooks with `--commit-msg` and declare rules in `.rattorney/commit-format.json` (or `.reqcoon/workspace.json`):

```bash
rattorney hook install --local --commit-msg
```

Example `.rattorney/commit-format.json` using a custom pattern:

```json
{
  "mode": "pattern",
  "pattern": "^[A-Z]+-[0-9]+: .+",
  "expectedForm": "<TICKET-ID>: <summary>",
  "example": "ENG-104: fix login timeout"
}
```

When `commitFormat` is disabled (the default) or a repository declares no format config, `rattorney hook commit-msg` exits `0` without refusing commits. Existing commits can be checked with `rattorney hook commit-msg --commit <sha>`.

