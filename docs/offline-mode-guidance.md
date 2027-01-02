# Native Decision Record: Remote Server Outage & `offline-mode` Guidance (`t-459afd`)

## Underlying Need

When `rattorney`'s shared remote server becomes unreachable and `offline_cache` falls back to local SQLite plus the queued outbox, agents need clear operational guidance only when the outage is sustained (`>= 30 s`), and a one-shot recovery notice when the remote server answers again — without flipping into offline habits on brief blips or receiving a spurious recovery notice if a queued offline message was never emitted before recovery.

## Owner-Only Facts vs Shared Facts & Enforced Denials vs Guidance

| Behaviour | Owner-only contract / outage facts (`rattorney`) | Classification |
|-----------|--------------------------------------------------|----------------|
| Refusing edits before `read_request`, on blocked scope/ambiguity, or on protected main/primary checkout | `MessageRecord` phase, `blockedPaths`, scope overlap, git worktree facts (`evaluateWriteGates`) | **Enforced denial** (hard `tool.before` refusal in `rattorney`; unchanged even when `rizzstructions` is unavailable) |
| Refusing focus changes that drop mandatory task-focus lock abilities | `TaskFocusLock.requiredAbilities` (`validateReadingFocus` / `checkFocusWorkAgainstLock`) | **Enforced denial** (hard refusal in `rattorney`) |
| Refusing `rattorney land` when git remote is unreachable | Git remote reachability check during `rattorney land` (`land-branch.ts`) | **Enforced denial** (hard CLI refusal keeping commits safely on the session branch) |
| Refusing offline-only remote-store operations when `store.offline_cache` is off (fail-closed remote store) | `config.store.offline_cache === false` + `StoreUnavailableError` | **Enforced denial** (hard store refusal) |
| Missing optional session focus advisory | `WorkFocus`, `AbilityCatalog`, open `in progress` request IDs (`evaluateSessionFocusWriteGate`) | **Guidance** (one-time `rattorney` advisory; never blocks) |
| Transient remote server outage silence (`< 30 s`) | `store.degraded`, `store.offlineSince` (from `SplitStore` / `CachedRemoteStore.outageGate`), per-`(program, session)` `OfflineModeSessionState` (`firstSeenAt`, `phase`) | **Guidance (silent)** — no contribution published; clears quietly if recovered before 30 s |
| Sustained remote server outage guidance (`>= 30 s`) | `store.degraded === true`, `nowMs - startMs >= 30_000`, `sinceIso` | **Guidance** (`rattorney/offline-mode`, `wireId: "offline-mode"`, `cadence: "per-turn"` — full on Turn 1, nudge on Turn 2+) |
| Queued offline message overtaken by recovery | `GET /state?...&contribution=rattorney/offline-mode` `deliveredRevision` absent or `< lastPublishedRevision` when `store.degraded` returns to `false` | **Guidance (withdrawn silently)** — `withdraw: true` drops the stale queued item before composition and suppresses any recovery notice |
| Post-outage recovery announcement | `deliveredRevision >= lastPublishedRevision` when `store.degraded` returns to `false` | **Guidance** (one-shot recovery notice on next prompt, then withdrawn silently once confirmed delivered so online prompts pay zero tokens) |
| Standalone fallback cue when `rizzstructions` is unavailable | `isRizzstructionsActive` / `standaloneContractCueText` | **Guidance** (1-line prompt cue; contract publisher fails open) |

## Traced Offline State Consumers

- **`rizzstructions`:** the legacy built-in `conditional-instructions/offline-mode.ts` is **deleted** by the Part 4 cutover (`t-0a28fa`, landed in `46678b919`); `src/conditional-instructions/` holds only the generic runtime rules and `companion-catalogue.ts` wires no offline-mode policy any more. `rizzstructions` therefore owns no offline-mode policy and consumes nothing of `contract.offline` / `contract.offlineSince` — it only carries the compiled `rattorney/offline-mode` contribution, whose `supersedesLegacyRuleId: "offline-mode"` still marks the legacy rule id as superseded so an older `rizzstructions` service that carries the legacy built-in never emits both.
- **`rattorney` (sole owner):** `src/guidance/offline-mode-policy.ts` (`evaluateOfflineModeGuidance`, `buildOfflineFacts`, `buildRecoveryFacts`, `needsOfflineModeStatusCheck`, `readOfflineModeState` / `writeOfflineModeState`) decides the guidance from the outage facts, and `adapters/contract-publisher.ts` (`offlineFields(store)`) and `ui/backend-status.ts` read `store.degraded` and `store.offlineSince` from `SplitStore` / `CachedRemoteStore`.

## Feature Toggle Independence

- `rattorney/offline-mode` is compiled unconditionally into `rizzplay/rattorney.json` (independent of `features.requests` and `features.tasks`) and published by `contract-publisher.ts` strictly on remote server outage/recovery state, so disabling `features.requests` or `features.tasks` never suppresses sustained-outage guidance or recovery retraction.

## Silence Cases

- Remote server is online with no prior delivered outage.
- Remote server outage is transient (`< 30 s`), including recovery before the threshold is crossed.
- Queued offline-mode contribution was deferred by prompt budget and the remote server recovered before host emission (withdrawn silently; zero recovery notice).
- Online turns after the one-shot recovery notice has been confirmed delivered.
- `rattorney` disabled in `cmoniq-tools.json`.
- Pre-contract `rizzstructions` service (`contributionContract` absent): falls back cleanly to legacy `namespace: "contract"`.
