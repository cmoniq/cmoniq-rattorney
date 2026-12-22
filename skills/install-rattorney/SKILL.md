---
name: "install-rattorney"
description: "Install, initialize, verify, update, or uninstall @cmoniq/cmoniq-rattorney on a developer machine using non-interactive CLI commands with --json output."
license: "Apache-2.0"
---

# Install rattorney

## Bootstrap

Use this skill when installing, initializing, diagnosing, updating, or removing `@cmoniq/cmoniq-rattorney`.

## Safety Invariants

- Always pass `--json` to lifecycle commands so machine-readable results stay on `stdout` and diagnostics stay on `stderr`.
- Preview `rattorney init --json` before applying changes; without `--yes`, `init` performs a dry run and modifies nothing.
- Never pass `--purge` to `rattorney uninstall` unless the user explicitly asks to delete `~/.config/rattorney/` and the local SQLite database.

## 1. Install

Requires **Node.js >= 22**.

```bash
node --version
npm install -g @cmoniq/cmoniq-rattorney
rattorney --version
```

## 2. Preview and Initialize

```bash
# Dry-run preview (writes nothing)
rattorney init --json

# Apply machine setup: config, local SQLite store, charter, tools registry, and IDE skills
rattorney init --yes --json
```

## 3. Verify with Doctor

```bash
rattorney doctor --json
```

Inspect every entry in `checks[]`. If any check reports `ok: false`, run its exact `remediation` command and re-run `rattorney doctor --json`. Pass `--repo <dir>` to also check repository-scoped wiring.

## 4. Update

```bash
npm update -g @cmoniq/cmoniq-rattorney
rattorney update --json
rattorney doctor --json
```

`update` migrates legacy configuration layouts and refreshes the tools registry, IDE plugin slots, and bundled skills without overwriting user settings or store data.

## 5. Uninstall

```bash
# Remove IDE skills, plugin slots, and registry entry while preserving config and local SQLite store
rattorney uninstall --json

# Remove everything including config, charter, and local SQLite store
rattorney uninstall --purge --json
```

## Optional repository hooks

Git hooks are opt-in per repository and are not installed globally by `rattorney init`. Enable them in a specific repository only when requested:

```bash
rattorney hook install --local
```

When uninstalling from a repository that enabled local hooks, pass `--repo <dir>` to `rattorney uninstall --repo <dir> --json` so the repository hook wiring is cleanly removed as well.
