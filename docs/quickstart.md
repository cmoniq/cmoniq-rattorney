<!-- generated: public-kit.docs-breadcrumb -->
<p align="left">
  <img src="../assets/icon.svg" alt="rattorney" width="28" height="28" align="absmiddle" />
  &nbsp;&nbsp;
  <a href="../README.md">README</a> &nbsp;/&nbsp; <strong>Quickstart</strong> &nbsp;/&nbsp; <a href="reference.md">Technical Reference</a> &nbsp;/&nbsp; <a href="../llms.txt"><code>llms.txt</code></a>
</p>
<!-- /generated -->

# rattorney Quickstart

Anchor your coding agents to explicit request contracts, persistent tasks and memories, isolated git worktrees, and verified commits in under five minutes.

---

## Why rattorney

Coding agents move fast, but without a contract they start editing before clarifying ambiguities, drop secondary parts of a multi-step prompt, lose decisions between sessions, and commit unverified files directly in your primary checkout.

**rattorney** runs locally on your machine with zero external services required:

- **Locks intent before edits** — records every distinct request and expected result before editing begins.
- **Tracks work within and across sessions** — persists request threads, tasks with verification checklists, incidents, and searchable memories in local SQLite.
- **Requires proof** — validates each request with observed evidence before closing or approving commits.
- **Protects your main branch** — pairs a tree-bound `pre-commit` approval gate with linked worktrees and `rattorney land`.

> [!IMPORTANT]
> Running `rattorney init` without `--yes` is a dry run: it lists every file it would write (`~/.config/rattorney/config.json`, `~/.config/rattorney/charter.json`, `~/.local/state/rattorney/rattorney.db`, IDE skills, and the Cmoniq tools registry) without changing the machine. It also names the shared IDE plugin slots it would install for every detected agentic IDE. Git hooks are installed per repository only when you run `rattorney hook install --local`.

---

## 5-Minute Install

Requires **Node.js >= 22**.

```bash
# 1. Install the CLI and stdio MCP server
npm install -g @cmoniq/cmoniq-rattorney

# 2. Preview what init will create (dry run)
rattorney init

# 3. Initialize config, local SQLite store, charter, registry entry, and IDE skills
rattorney init --yes

# 4. Verify every component is healthy
rattorney doctor --json

# 5. (Optional) Install git hooks in a repository to enforce the tree-bound commit gate
rattorney hook install --local
```

<details>
<summary><strong>Lifecycle command flags</strong></summary>

| Option | Purpose |
| :--- | :--- |
| `--yes` | Apply changes during `rattorney init` (without `--yes`, `init` only previews changes) |
| `--json` | Emit one machine-readable JSON document on `stdout` (`init`, `update`, `doctor`, `uninstall`) |
| `--repo <dir>` | Target a specific git repository for `doctor`, `update`, or `uninstall` |
| `--purge` | Also remove stored config and local SQLite data during `rattorney uninstall` |

</details>

---

## Copy-Paste Agent Prompt

> [!TIP]
> Prefer letting your coding agent verify the setup? Paste this prompt — every command returns deterministic `--json` output on `stdout`:

```text
Install and initialize @cmoniq/cmoniq-rattorney.
Run `rattorney init --yes --json`, then run `rattorney doctor --json`.
If any check fails, report its exact remediation command from the JSON output and confirm the store backend and skills status.
```

---

## Core Recipes

### 1. Connect your IDE via stdio MCP

Point your coding IDE's MCP configuration at `rattorney mcp` (pass `--require-session` when multiple chats share one server instance):

```json
{
  "mcpServers": {
    "rattorney": {
      "command": "rattorney",
      "args": ["mcp", "--require-session"]
    }
  }
}
```

### 2. Toggle individual features

Every feature in rattorney toggles independently without presets. For example, enable linked worktrees or disable incidents:

```bash
rattorney config show --json
rattorney config feature worktrees true --json
rattorney config set --incidents false --json
```

### 3. Work in an isolated session worktree and land safely

Create a linked worktree on a session branch, commit with tree-bound approval, and land cleanly onto your base branch:

```bash
rattorney worktree create session/demo --json
rattorney commit approve --all
rattorney land --dry-run --json           # preview landing (exits 0 when ready, 1 with problems when refused)
rattorney land --finish --json
rattorney worktree clean --json           # dry-run report of removable worktrees
rattorney worktree clean --apply --json   # remove safe landed or untouched worktrees
```

### 4. Track tasks and memories across sessions

```bash
rattorney task create --project demo --title "Add health endpoint" --verify "npm test passes"
rattorney task ready --project demo
rattorney memory add --title "API rate limit decision" --body "Retry with exponential backoff on 429." --tags api,resilience
rattorney memory search "rate limit"
```

### 5. Clean uninstall

```bash
# Remove IDE skills, hooks, and registry entry (keeps your config and SQLite store)
rattorney uninstall --json

# Remove everything including config and local SQLite data
rattorney uninstall --purge --json
```

<details>
<summary><strong>Run as a shared authenticated HTTP service (optional)</strong></summary>

When multiple workstations share one store, run `rattorney serve` behind `RATTORNEY_API_TOKEN` and point clients at it with `store.backend = "remote"`:

```bash
RATTORNEY_API_TOKEN="your-secret-token" rattorney serve --host 127.0.0.1 --port 8787
```

Clients can reference the API token via `@cmoniq/cmoniq-lockodile` URIs (`sops://`, `env://`, or `file://`) in `~/.config/rattorney/config.json` so plaintext secrets stay out of config files.

</details>

<!-- generated: public-kit.docs-footer -->
---

<p align="center">
  <a href="reference.md"><strong>Next: Technical Reference &rarr;</strong></a>
  <br /><br />
  <img src="../assets/cmoniq-wordmark.svg" alt="Cmoniq" height="20" />
</p>
<!-- /generated -->
