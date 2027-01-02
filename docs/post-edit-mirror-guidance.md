# Native Decision Record: `post-edit-mirror` Guidance & Adherence Recording (`t-18fbe3`)

## Underlying Need

After a write tool finishes, the agent needs a single, concise check naming each newly modified repository file so incidental or unrequested edits are caught early before they accumulate into a tangled diff. At the same time, deterministic adherence measurement (`rizzstructions adherence`) must measure whether request-reading deliveries were followed by real recording calls (`read_request` / `rattorney request reading`) across both historical and migrated deliveries without hard-coding `rattorney` branches inside `rizzstructions`'s generic adherence evaluator.

## Available Evidence & Owner-Only Facts

`rattorney` owns the facts that decide `post-edit-mirror` eligibility and adherence checks:

- **Owner-only facts (kept inside `rattorney`):**
  - Cumulative modified paths recorded on the governing `MessageRecord` (`snapshot.paths`) and the governing message record ID (`current.id`) used as the per-turn boundary for full vs same-turn compact wording.
  - Per-`(program, session)` mirrored-path state persisted under `${XDG_STATE_HOME}/rattorney/post-edit-mirror/<hash>.json` (mode `0o600`), tracking `knownPaths`, `pendingPaths`, `inFlightPaths`, `lastPublishedRevision`, and `lastDeliveredTurnKey` so short-lived CLI/hook processes, concurrent sessions, and `rizzstructions` restarts never lose or duplicate file checks and never leak paths across sessions or programs.
  - Repository membership check (`isFileOfRepository`) distinguishing repo-relative checkout paths and absolute paths inside a Git clone or linked worktree (`.git` directory or file) from scratch files outside repositories.
  - Charter switch `features.requests` (independent of `features.tasks`).
- **Shared facts & generic runtime mechanisms (kept domain-agnostic in `rizzler` and `rizzstructions`):**
  - `namespace: "contract"` retains `paths`, `lastWrite`, `activeRequests`, `focus`, `requirements`, and `offline` for generic handbook matching, compaction, and pre-cutover coexistence.
  - `cadence: "step"` (`until: "step-end"`) paired with `pace: { perRevision: true }` lets any owner publish a one-shot step check that fires once per revision, queues cleanly across `observeOnly` steps until the next speakable event, stays silent once confirmed, and emits zero spurious withdrawal notices.
  - Generic `loadAdherenceContributionAliases` maps any compiled contribution's canonical `<owner>/<id>` ref to its declared `wireId` so historical and new deliveries evaluate against the owner's compiled `followUpChecks` with zero tool-specific branches in `rizzstructions/src/adherence/`.

## Intervention

- `rattorney/rizzdeck/rizzdeck.json` declares `rattorney/post-edit-mirror` (`wireId: "post-edit-mirror"`, `supersedesLegacyRuleId: "post-edit-mirror"`, `when: requests`, `on: ["tool.after", "prompt"]`, `priority: "high"`, `cadence: "step"`, `pace: { perRevision: true }`) compiled into `rattorney/rizzplay/rattorney.json`.
- `src/guidance/post-edit-mirror-policy.ts` decides eligibility, filters to repository files, bounds each batch safely within the 4,096 B `contribute.facts` envelope (overflow carried to the next batch), and formats full vs same-turn compact wording.
- `src/adapters/contract-publisher.ts` checks `GET /state?...&contribution=rattorney/post-edit-mirror` only when an unconfirmed batch is in flight so `observeOnly` steps merge cleanly without dropping files and confirmed deliveries advance the turn marker.
- `rattorney/request-reading` continues to carry `followUpChecks` for MCP (`read_request`, `mcp__rattorney__read_request`, `rattorney_read_request`) and CLI (`rattorney request reading`) recording calls.

## Expected Behaviour

- **First repository edit in a turn (with active request or chat-only):** emits full wording (`Accountability check — newly modified file(s): <paths>. Does an active request need this change? ...`) once on `tool.after` (or queued to the next speakable `prompt` when `observeOnly: true`).
- **Second repository edit in the same turn:** emits compact wording (`Post-edit check — newly modified file(s): <paths>. Needed by an active request?`).
- **Repository edit in a new turn:** restores full wording for the newly modified files.
- **Service restart:** already-mirrored files are neither re-emitted nor forgotten; subsequent edits to new files still fire normally.
- **Adherence evaluation:** both historical `request-reading` and canonical `rattorney/request-reading` deliveries resolve to `rattorney`'s compiled `followUpChecks` with `source: "rizzplay"` and zero `rattorney`-specific branches in `rizzstructions/src/adherence/`.

## Silence Cases

- No active requests and not `isChatOnly` (edits made while idle are marked known and withdrawn/suppressed so they never carry into a later request).
- Non-repository scratch files (absolute paths with no ancestor `.git` file or directory).
- Files already mirrored in the session, or non-writing steps (`read`, `grep`, prompts with no new edits).
- `features.requests === false` or `rattorney` disabled in `cmoniq-tools.json`.
- Pre-contract `rizzstructions` service (`contributionContract` absent): falls back silently to legacy `namespace: "contract"`.

## Enforced Guards Preserved & Separate Findings for Review

- **Enforced guards unchanged:** normal write refusal (`evaluateWriteGates` refusing writes before `read_request` / on blocked scope / on main or primary checkout) and standalone focus protection (`evaluateSessionFocusWriteGate` one-time advisory and `validateReadingFocus` mandatory task-focus lock enforcement) remain enforced strictly inside `rattorney` and are never weakened by live guidance migration.
- **Separate additive generic changes flagged for review:**
  1. `rizzler`: added `"step"` to `RIZZDECK_CONTRIBUTION_CADENCES` and wired `deck.contributions[].adherenceChecks` into `run-checks.ts` (previously validated in `validate-contributions.ts` but omitted from `collectMatchingChecks`).
  2. `rizzstructions`: added `"step"` cadence (`until: "step-end"`) in `contribution-catalogue.ts` and generic `ref -> wireId` alias resolution in `adherence/catalog.ts` + `adherence/evaluate.ts`.
  3. Legacy `post-edit-mirror` is **deleted** from `rizzstructions` by the Part 4 cutover (`t-0a28fa`, landed in `46678b919`); `rattorney` is the sole owner of the post-edit-mirror policy, the wording, and the follow-up checks.
