<!-- generated: public-kit.readme-header -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/lockup-light.svg" />
    <img src="./assets/lockup-light.svg" alt="rattorney by Cmoniq — Request contracts, tasks, memories, and worktree landing" width="704" height="110" />
  </picture>
</p>

<p align="center"><strong>Your agent captures your intent before editing, remembers your work within and across sessions, proves every result, and lands only verified commits.</strong></p>

<p align="center">
  <img src="./assets/badges.svg" alt="Apache-2.0 · Node.js >= 22 · Local SQLite · MCP + CLI + Hooks" width="600" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@cmoniq/cmoniq-rattorney"><img src="https://img.shields.io/npm/v/%40cmoniq%2Fcmoniq-rattorney?style=flat-square&amp;color=0EB39C&amp;label=npm" alt="npm version" /></a>
  &nbsp;
  <a href="https://github.com/cmoniq/cmoniq-rattorney/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/cmoniq/cmoniq-rattorney/ci.yml?branch=main&amp;style=flat-square&amp;label=CI" alt="CI status" /></a>
</p>

<p align="center">
  <a href="docs/quickstart.md"><strong>Quickstart</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="docs/reference.md"><strong>Technical Reference</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="llms.txt"><strong><code>llms.txt</code> (For Agents)</strong></a>
</p>
<!-- /generated -->

---

**rattorney** (`@cmoniq/cmoniq-rattorney`) anchors coding agents in a local SQLite store of explicit request contracts, tasks, memories, and incidents — keeping every session in its own linked git worktree until its work is validated. A tree-bound commit gate and safe landing flow ensure only verified, approved changes reach your base branch.

<!-- generated: public-kit.readme-glance -->
- **Why** — Intent before the first edit · Memory within and across sessions · Evidence before closing · Isolated worktrees and verified commits → [more](#why-rattorney)
- **Better with** — <img src="./assets/companions/squirrelevant.svg" alt="" width="20" height="20" align="absmiddle" /> squirrelevant · <img src="./assets/companions/rizzstructions.svg" alt="" width="20" height="20" align="absmiddle" /> rizzstructions · <img src="./assets/companions/reqcoon.svg" alt="" width="20" height="20" align="absmiddle" /> reqcoon → [gains](#better-with-cmoniq)
- **Start** — `npm install -g @cmoniq/cmoniq-rattorney` then `rattorney init --yes` → [Get Started](#get-started)
- **Surface** — `rattorney mcp` · `rattorney <command>` · `rattorney hook install` → [Interface Surface](#interface-surface)
<!-- /generated -->

<!-- diagram-spec: ./assets/lifecycle.json -->
<p align="center">
  <img src="./assets/lifecycle.svg" alt="rattorney lifecycle: 01 Capture Intent -> 02 Worktree Edit -> 03 Prove Result -> 04 Approve and Land with validation return loop" width="840" />
</p>

```text
WITHOUT rattorney — agent starts editing immediately, drifts across turns, commits unverified files:
  prompt -> edits files in primary checkout -> forgets second half of prompt -> git commit

WITH rattorney — every turn follows an explicit, verifiable contract:
  1. read_request      captures every distinct request & expected result before the first edit
  2. worktree + task   isolates edits in a linked worktree; keeps tasks, memories & incidents in SQLite
  3. validate_request  records observed test/check evidence against each expected result
  4. commit + land     tree-bound pre-commit gate accepts only approved trees; rattorney land rebases & lands
```

<p align="center"><sub><em>The request-to-landing lifecycle enforced through rattorney's MCP server, CLI, and git hooks.</em></sub></p>

## Why rattorney

- **Intent before the first edit** — every user message is recorded as explicit, atomic requests (`read_request` / `clarify_request`) with expected results before file edits proceed.
- **Memory within and across sessions** — request threads keep multi-turn intent intact inside a session, while tasks, incidents, and searchable memories persist across sessions in local SQLite (`~/.local/state/rattorney/rattorney.db`).
- **Evidence before closing** — `validate_request` checks each request against its expected result with observed evidence before replying or releasing a commit approval.
- **Isolated worktrees and verified commits** — linked session worktrees keep parallel sessions off the primary checkout, a tree-bound `pre-commit` gate blocks unapproved trees, and `rattorney land` rebases and lands cleanly.

<!-- generated: public-kit.readme-companions -->
## Better with Cmoniq

rattorney runs on its own. Each tool below adds a gain when it runs next to it.

<details>
<summary><img src="./assets/companions/squirrelevant.svg" alt="" width="20" height="20" align="absmiddle" />&nbsp; <strong>+ squirrelevant</strong> — Re-read task snapshots drop out: only the latest view of each task stays in context.</summary>

Every rattorney task command (create, show, edit, update) prints the task as a marked section. When squirrelevant runs alongside rattorney, superseded reads of the same task are cut from long sessions while staying recallable by ID.

```bash
npm install -g @cmoniq/cmoniq-squirrelevant
squirrelevant init --yes
```

→ [github.com/cmoniq/cmoniq-squirrelevant](https://github.com/cmoniq/cmoniq-squirrelevant)

</details>

<details>
<summary><img src="./assets/companions/rizzstructions.svg" alt="" width="20" height="20" align="absmiddle" />&nbsp; <strong>+ rizzstructions</strong> — Task focus steps automatically lock and unload active agent abilities in your IDE.</summary>

When a session claims a task carrying a multi-step focus, rattorney publishes the active step to rizzstructions, locks its required abilities as a lower bound, and transitions cleanly to the next step as each step concludes or skips.

```bash
npm install -g @cmoniq/cmoniq-rizzstructions
rizzstructions init --ide auto
```

→ [github.com/cmoniq/cmoniq-rizzstructions](https://github.com/cmoniq/cmoniq-rizzstructions)

</details>

<details>
<summary><img src="./assets/companions/reqcoon.svg" alt="" width="20" height="20" align="absmiddle" />&nbsp; <strong>+ reqcoon</strong> — Tracked writes bind to live workspace requirements — missing project lookups or stale requirement text are caught before code changes land.</summary>

In workspaces with reqcoon projects, rattorney accepts readings freely (refusing only stale inherited contexts) and enforces requirement coverage at detected write time on tracked implementation and specification paths per project, naming manifest-linked SRQ ids and exact reqcoon commands on refusal.

```bash
npm install -g @cmoniq/cmoniq-reqcoon
```

→ [github.com/cmoniq/cmoniq-reqcoon](https://github.com/cmoniq/cmoniq-reqcoon)

</details>

<sub>All Cmoniq tools: <a href="https://cmoniq.eu">cmoniq.eu</a></sub>
<!-- /generated -->

## Get Started

Requires **Node.js >= 22**. Runs 100% locally with embedded SQLite by default — no server, Docker, or cloud account required.

```bash
npm install -g @cmoniq/cmoniq-rattorney   # 1. Install the CLI and MCP server
rattorney init --yes                      # 2. Write config, local SQLite store, charter, IDE plugin slots, and IDE skills
rattorney doctor --json                   # 3. Verify config, store, charter, skills, and registry
rattorney hook install --local            # 4. Enable the tree-bound commit gate in a repository
```

### MCP Client Config

Add `rattorney mcp` (`io.github.cmoniq/rattorney`) to your MCP client configuration (pass `--require-session` when multiple chats share one server instance):

```json
{
  "mcpServers": {
    "rattorney": {
      "command": "rattorney",
      "args": ["mcp"]
    }
  }
}
```

[![rattorney MCP server on Glama](https://glama.ai/mcp/servers/cmoniq/cmoniq-rattorney/badges/score.svg)](https://glama.ai/mcp/servers/cmoniq/cmoniq-rattorney)

Browse the `rattorney` listing on [Glama](https://glama.ai/mcp/servers/cmoniq/cmoniq-rattorney) to inspect its quality score and metadata, or test MCP servers with the [Glama MCP Inspector](https://glama.ai/mcp/inspector).

> [!TIP]
> Ready to connect your coding agent via MCP, toggle individual features, or run multi-session worktrees? See the **[5-Minute Quickstart](docs/quickstart.md)** for a copy-paste agent setup prompt and workflow recipes.

## Interface Surface

rattorney exposes the same contract engine across three interfaces:

| Interface | Purpose |
| :--- | :--- |
| `rattorney mcp` | JSON-RPC 2.0 stdio MCP server exposing 26 tools for requests, tasks, incidents, memories, worktrees, and focus |
| `rattorney <command>` | Full CLI for lifecycle (`init`, `update`, `doctor`, `uninstall`), requests, tasks, memories, worktrees, commits, and landing |
| `rattorney hook install` | Git hooks (`pre-commit`, `pre-merge-commit`, `post-commit`, `pre-push`, optional `commit-msg`) backed by a commit ledger |

<details>
<summary><strong>Storage backends &amp; modular feature toggles</strong></summary>

1. **Local-first by default (`backend: "local"`)**: stores all records in `~/.local/state/rattorney/rattorney.db` using embedded SQLite — zero external services required.
2. **Optional shared backends**: switch to `remote` (split workstation storage: local SQLite keeps session request contracts, approval tokens, and the commit ledger always available offline, while shared work items — tasks, incidents, and memories — sync with `rattorney serve` via `lockodile` URI secret resolution and optional offline cache) or `couchdb` when sharing state across machines.
3. **11 independent feature toggles**: turn `requests`, `tasks`, `incidents`, `memories`, `reqcoonLookup`, `commitGate`, `commitFormat`, `worktrees`, `pipelineWait`, `documentationWarning`, or `promptProvenance` on or off individually with `rattorney config set` or `rattorney config feature`. See [docs/reference.md](docs/reference.md).

</details>

<!-- generated: public-kit.readme-footer -->
## Documentation

| Document | What's Inside |
| :--- | :--- |
| **[Quickstart Guide](docs/quickstart.md)** | 5-minute install, copy-paste agent setup prompt, core workflow recipes, worktrees, and clean uninstall |
| **[Technical Reference](docs/reference.md)** | Complete CLI commands and flags, exit codes, JSON config and feature toggles, 26 MCP tools, git hooks, and storage backends |
| **[`llms.txt`](llms.txt)** | Compact machine-friendly entry point for coding agents |

## License

> [!NOTE]
> Licensed under **Apache License 2.0 (`Apache-2.0`)** — free, local, open source software running on your machine.

---

<p align="center">
  <img src="./assets/cmoniq-wordmark.svg" alt="Cmoniq" height="24" />
  <br />
  <sub>Part of the <strong>Cmoniq</strong> modular AI-engineering toolset &middot; <code>@cmoniq/cmoniq-rattorney</code></sub>
</p>
<!-- /generated -->
