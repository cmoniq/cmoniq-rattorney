# Request-Reading and Accountability-Card Guidance (Native Decision Record)

`rattorney` owns the policy, wording, dynamic fact selection, and adherence follow-up checks for
`request-reading` and `accountability-card`, delivering them through `rizzstructions`'s generic
contribution contract (`POST /state` `contribute`, `contributionContract: 1`, compiled in
`rizzplay/rattorney.json`).

Part 1 of `t-b0353c` (`t-cb3a7c`). The legacy built-in rules in `rizzstructions` are **deleted** by the
Part 4 cutover (`t-0a28fa`, landed in `46678b919`): `src/conditional-instructions/` holds only the
generic runtime rules and `companion-catalogue.ts` wires no request-reading or accountability policy
any more, so `rattorney` is the sole owner of both. `supersedesLegacyRuleId` still marks the two
rule ids as superseded, so an older `rizzstructions` service that still carries the legacy built-in
never emits both.

## The need

- **`request-reading`:** Before modifying files on a new user turn, the agent must record a genuine
  four-ears reading (`read_request` / `rattorney request reading`) without cross-field copying or
  filler, and pass `focus` (or call `focus_work`) before editing.
- **`accountability-card`:** While requests remain in flight across turns, restarts, and IDE
  compactions, the agent needs the exact active request list — including which request is `current`,
  each `expected-result`, optional `higher-goal` and `ambiguity`, and non-neutral message mood or
  self-disclosure — without losing track after a compaction summary.

Both decisions depend directly on `rattorney`'s private request ledger and charter feature switches
(`features.requests`), which belong in `rattorney` rather than inside `rizzstructions`'s generic
runtime.

## The available evidence (owner-only facts vs. shared session facts)

| Fact | Owner / source | Role |
| :--- | :--- | :--- |
| Request phase (`reading`, `working`, `validated`, ...), `isChatOnly`, active requests (`meaning`, `expectedResult`, `higherGoal`, `ambiguity`, `phase`, `current`), non-neutral `mood` / `selfDisclosure` | `rattorney` (`RequestContractEngine` / `buildContractState`) | Owner-only contract ledger facts driving `request-reading` and `accountability-card` guidance |
| Available focus abilities and profiles (`<= 240` chars inline menu vs. `focus_work` pointer) | `@cmoniq/cmoniq-ide-adapter` (`readAbilityCatalogWithProfiles`, `formatFocusMenu`) | Hydrates `focusLine` and `focusMenu` for `request-reading` |
| Charter feature toggle `features.requests` (independent of `features.tasks`) | `rattorney` config (`loadFeatures`) | Gates both compiled rizzplay inclusion (`when: { condition: { name: "requests" } }`) and runtime contribution publication |
| Shared session facts on `namespace: "contract"` (`focus`, `activeRequests`, `paths`, `requirements`, `offline`) | Published by `rattorney`, read by `rizzstructions` | Retained for generic `requestMatches`, focus projection, and compaction |
| Write-gate denials (`tool.before`: unread prompt, unfocused write, main/checkout/scope/requirement/blockedPaths guards) | `rattorney` (`evaluateWriteGates`) | Enforced denials — independent of `rizzstructions` availability and completely separate from guidance |

## The intervention

- `rizzdeck/rizzdeck.json` declares `contributions[]` entries `request-reading` (`wireId: "request-reading"`,
  `supersedesLegacyRuleId: "request-reading"`, `on: ["prompt"]`, `cadence: "per-turn"`, `followUpChecks`
  for `read_request` MCP & CLI spellings) and `accountability-card` (`wireId: "accountability-card"`,
  `supersedesLegacyRuleId: "accountability-card"`, `on: ["prompt", "compaction.after"]`, `cadence: "per-turn"`,
  `factJoin` for newline/pipe-separated rows), backed by static prose templates in
  `rizzdeck/files/contribution-request-reading.md` and `rizzdeck/files/contribution-accountability-card.md`.
- `src/guidance/request-reading-policy.ts` evaluates `phase === "reading" && !isChatOnly` and produces
  bounded dynamic facts (`recordLine`, `focusLine`, `sessionHint`, `focusMenu`).
- `src/guidance/accountability-card-policy.ts` evaluates `activeRequests.length > 0`, formats full,
  brief, and nudge rows plus non-neutral mood/self-disclosure context, and proportionally bounds row
  lengths when many long requests are active so `contribute.facts` always stays within the `4096` B
  total cap and `512` B per-string cap while still naming every active request.
- `src/guidance/contract-contributions.ts` loads compiled `ref` + `digest` from `rizzplay/rattorney.json`,
  allocates cross-process monotonic revisions (`nextContributionRevision`), and builds session-scoped
  `POST /state` `contribute` envelopes (active or explicit `withdraw: true`).
- `src/adapters/contract-publisher.ts` feature-detects `contributionContract >= 1` via
  `rizzstructionsServiceInfo` and publishes both contributions alongside `namespace: "contract"`
  whenever `features.requests !== false`.

## Expected behaviour & when to stay silent

- **Unread user turn (`phase === "reading"`, not chat-only):** publishes `rattorney/request-reading`
  -> speaks `full` on Turn 1, shortened single-line `nudge` on subsequent turns while held, and `full`
  again after compaction.
- **After `read_request` (`phase !== "reading"` or chat-only):** withdraws `rattorney/request-reading`
  silently (zero tokens while working/validated/chat-only).
- **In-flight requests (`activeRequests.length > 0`):** publishes `rattorney/accountability-card`
  (marking `current: true` in every form) -> speaks `full` on first appearance, whenever active
  requests change (focused/refined/added/closed), and after compaction; speaks shortened `nudge` on
  subsequent unchanged turns; survives `rizzstructions` service restart via persisted `SessionMemory`.
- **No active requests (`activeRequests.length === 0`):** withdraws `rattorney/accountability-card`
  silently.
- **Feature toggle `features.requests: false` or `rattorney` disabled in `cmoniq-tools.json`:**
  publishes and delivers zero request/accountability guidance while leaving `features.tasks` and
  other tools untouched.
- **Session isolation:** contributions are strictly per `(program, session)` — zero cross-session
  leakage.
- **Service unavailable / pre-contract service:** fails open without disrupting hooks, MCP tools,
  CLI commands, or write-gate enforcement.

## Findings for review

- **Cutover completed:** the legacy built-in rules (`request-reading.ts`, `accountability.ts`) and the
  built-in adherence specs in `rizzstructions` are **deleted** by the Part 4 cutover (`t-0a28fa`,
  landed in `46678b919`), after `post-edit-mirror` (`t-18fbe3`) and `offline-mode` (`t-459afd`)
  migrated. `rattorney` is the sole owner of the policy, the wording, and the follow-up checks of all
  four rules.
- Generic `cadence: "per-turn"` and `factJoin` were added additively to `@cmoniq/cmoniq-rizzler`
  and `@cmoniq/cmoniq-rizzstructions`, and `SessionMemory` now persists active per-session
  `storedContributions` across service restarts so every owner's session contributions survive
  restarts symmetrically with `ContractStore`.
