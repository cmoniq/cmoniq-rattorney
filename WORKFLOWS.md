# rattorney — Workflows

How people and agents use `rattorney` to answer sessions, hand over tasks, commit and land. [DESIGN.md](./DESIGN.md) describes the screens, and
`05_documentation/06_design/user-workflows.md` describes the form of this file.

---

## `WF-RAT-01` — Answer a waiting agent session

- **Kind:** `ui`
- **Traces to:** `SRQ-RAT-212`, `SRQ-RAT-214`, `SRQ-RAT-216`, `SRQ-RAT-217`, `SRQ-RAT-218`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** A session waits for an answer or a judgement of the developer
- **Interaction budget:** `0` clicks to read the question, and `2` interactions to answer it
- **Success criterion:** The session goes on with the answer, or its request is closed
- **Proof:** `test/ui-live-control.test.ts` (`WF-RAT-01`), `test/ui-requests.test.ts` (`WF-RAT-01`), `test/ui-needs-you-actions.test.ts` (`WF-RAT-01`), `test/ui-decision-context.test.ts` (`WF-RAT-01`)
- **Connections:** `rattorney -> agents (cli)`, `ide-adapter -> agents (cli)`, `rattorney -> logs (file)`
- **Map view:** `turn`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Needs you now`) or `Live` | Read the question, then click `Respond…` | The drawer shows the question, the evidence and what the session waits with | 1. First Load (`Overview`) | `/` Session drawer |
| 2a | `/` Session drawer | Write the answer and send it | The session goes on, and the question leaves the list | 2. Triage (`Tasks` / `Live`) | `/` `Overview` |
| 2b | `/` Session drawer | Click `Copy reply`, then `Focus window` or `Attach session` | The window of the session comes to the front | 2. Triage (`Tasks` / `Live`) | Window of the session |
| 2c | `/` Session drawer | Click `Resume in <IDE>`, with an answer if you like | A terminal opens with the stopped session | 2. Triage (`Tasks` / `Live`) | Terminal of the session |
| 2d | `/` Session drawer | Click `Accept request` or `Dismiss / Supersede` | The request is closed | 2. Triage (`Tasks` / `Live`) | `/` `Overview` |

**Variants**

| Session | Way to answer |
|---|---|
| Runs in OpenCode or Codex | Step 2a |
| Runs in Claude Code or Antigravity | Step 2b, because the page cannot send to it |
| Is stopped | Step 2c |
| Many old requests under `Stale / not running` | `Dismiss stale (N)` closes them all |

- **Recovery & edge branches:**
  - **The answer cannot be sent:** The drawer says why, and the session is untouched → use Step 2b.
  - **The window cannot be brought to the front:** Copy the answer and open the session yourself → ends there.
  - **The page is not allowed to act, or the request is gone:** A message says so, and nothing is changed → refresh with `r` and rejoin Step 1.
  - **The page loses its connection:** It shows that it reconnects → `r` refreshes at once, then rejoin Step 1.

---

## `WF-RAT-02` — Answer a handover and give the work back

- **Kind:** `ui`
- **Traces to:** `SRQ-RAT-213`, `SRQ-RAT-214`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** An agent handed a task to the developer, or a task was blocked by hand
- **Interaction budget:** `1` click to open the task, `1` per manual check, and `1` to give the work back
- **Success criterion:** The checks hold the results of the developer, and the task is open for an agent with the outcome as its next step
- **Proof:** `test/ui-handoff-actions.test.ts` (`WF-RAT-02`), `test/ui-needs-you-actions.test.ts` (`WF-RAT-02`), `test/ui-decision-context.test.ts` (`WF-RAT-02`)
- **Connections:** `rattorney -> logs (file)`
- **Map view:** `turn`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Needs you now`) | Click `Respond…` on the task | The task drawer opens with the handover and the checks | 1. First Load (`Overview`) | `/` Task drawer |
| 2 | `/` Task drawer | Set each manual check to `passed`, `failed` or `skipped`, with a comment if it helps | The progress of the checks changes in place | 2. Triage (`Tasks` / `Live`) | `/` Task drawer |
| 3a | `/` Task drawer | Write the outcome and click `Hand back to agent` | The task leaves `Needs you now` and is open for an agent | 2. Triage (`Tasks` / `Live`) | `/` `Overview` |
| 3b | `/` Task drawer | Write the outcome and click `Hand back & Launch IDE…` | The composer opens with the task and the outcome; nothing is saved yet | 3. Decide / Dispatch | `/` Launch composer (Step 3 of `WF-RAT-03`) |

**Variants**

| Situation | What differs |
|---|---|
| `Hand back…` on a row or a card | Opens the composer of Step 3b at once, without the checks |
| The task was blocked by hand | `Unblock…` opens the drawer, and `Unblock to Open` ends Step 3a |
| No outcome is needed | `Clear handoff` ends Step 3a |
| A dispatcher is configured | `Send to <name>` replaces `Hand back to agent` |

- **Recovery & edge branches:**
  - **Another session holds the task:** The change is refused, and the message names the session and the end of its lease → wait or ask that session, then rejoin Step 2 or 3a.
  - **The outcome is empty:** The drawer asks for it and changes nothing → rejoin Step 3a.
  - **The task carries a veto:** The drawer offers no launch and shows how to lift the veto → ends here.

---

## `WF-RAT-03` — Start a session on ready work

- **Kind:** `ui`
- **Traces to:** `SRQ-RAT-195`, `SRQ-RAT-212`, `SRQ-RAT-213`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** The developer wants to start the next task on this machine
- **Interaction budget:** `2` clicks: `Launch` on the task and `Launch Session` in the composer
- **Success criterion:** A terminal on this machine runs the chosen IDE and model with the prompt of the task
- **Proof:** `test/ui-triage-views.test.ts` (`WF-RAT-03`), `test/ui-overview-and-launch.test.ts` (`WF-RAT-03`), `test/ui-launch-composer.test.ts` (`WF-RAT-03`), `test/ui-launch.test.ts` (`WF-RAT-03`), `test/ui-quotapus.test.ts` (`WF-RAT-03`)
- **Connections:** `rattorney -> quotapus (http)`, `rattorney -> agents (cli)`, `rattorney -> logs (file)`
- **Map view:** `batch`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Ready to start`) or `Tasks` | Find the task; `/` starts a search, and filters narrow by host, project or tag | Ready tasks are listed; a search also opens the folded `Waiting` and `Backlog` | 2. Triage (`Tasks` / `Live`) | `/` `Tasks` or `Overview` |
| 2 | `/` Task card | Click `Launch`; for several tasks, click `+ Queue` on each and then `Launch` | The composer opens with the tasks, the models and the free quota | 2. Triage (`Tasks` / `Live`) | `/` Launch composer |
| 3 | `/` Launch composer | Read the warnings, then choose IDE, model and effort | Each warning names the task and the reason | 3. Decide / Dispatch | `/` Launch composer |
| 4 | `/` Launch composer | Click `Launch Session`; `Escape` closes the composer without a start | A terminal opens with the session | 3. Decide / Dispatch | Terminal of the IDE |

- **Recovery & edge branches:**
  - **A warning names a veto, a claim, another host or an open predecessor:** Nothing is changed → remove the task, press `Escape`, or start it knowingly in Step 4.
  - **The task is handed to a person:** Choose `Hand back & launch`, or `Keep handoff & pair` → rejoin Step 4.
  - **`quotapus` does not answer:** The composer works without the advice on the quota → continue with Step 3.
  - **The IDE or the terminal is missing:** The message names it, and nothing starts → choose another IDE and rejoin Step 3.
  - **No task matches the filters:** The empty list offers a reset → rejoin Step 1.
  - **A dispatcher is configured:** `Send to <name>` hands the task over without a terminal → ends at `Overview`.

---

## `WF-RAT-04` — Find stalled background work and settle sync conflicts

- **Kind:** `ui`
- **Traces to:** `SRQ-RAT-194`, `SRQ-RAT-214`, `SRQ-RAT-230`, `SRQ-RAT-231`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** The developer looks at `Overview` between sessions, or after an outage of the remote store
- **Interaction budget:** `0` clicks to see a stalled worker or a conflict, and `1` click to open the task or to settle the conflict
- **Success criterion:** The developer knows the task of each stalled worker, and no conflict waits for a decision
- **Proof:** `test/ui-backend-status.test.ts` (`WF-RAT-04`), `test/ui-work-records.test.ts` (`WF-RAT-04`), `test/ui-needs-you-actions.test.ts` (`WF-RAT-04`), `test/ui-worker-visibility.test.ts` (`WF-RAT-04`), `test/ui-decision-context.test.ts` (`WF-RAT-04`)
- **Connections:** `rattorney -> logs (file)`
- **Map view:** `ops`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` | Look at `Needs you now` and at the `Workers` strip | Conflicts and stalled workers stand out; without workers the strip is absent | 1. First Load (`Overview`) | `/` `Overview` |
| 2a | `/` `Overview` (`Workers`) | Click the task of a stalled worker | The task drawer opens with its links to pull requests and checks | 2. Triage (`Tasks` / `Live`) | `/` Task drawer |
| 2b | `/` `Overview` (`Needs you now`) | Click `Inspect diff` on a conflict | A drawer compares the remote and the local version field by field | 4. Dirty / Error / Recovery | `/` Conflict drawer |
| 3 | `/` Conflict drawer | Click `Keep remote` or `Keep local` | The conflict disappears, and the task list is fresh | 4. Dirty / Error / Recovery | `/` `Overview` |

- **Recovery & edge branches:**
  - **The remote store still does not answer:** Both versions stay, and the page shows the age of its data → press `Retry` later and rejoin Step 3.
  - **The conflict was settled elsewhere:** The page says that it is unknown → refresh with `r` and rejoin Step 1.
  - **The browser is not at hand:** The drawer shows the `rattorney conflict resolve` command for a terminal → ends there.

---

## `WF-RAT-05` — Answer a prompt with a recorded reading and a validated result

- **Kind:** `agent`
- **Traces to:** `SRQ-RAT-002`, `SRQ-RAT-052`, `SRQ-RAT-075`, `SRQ-RAT-175`, `SRQ-RAT-188`, `SRQ-RAT-209`, `SRQ-RAT-217`, `SRQ-RAT-226`, `SRQ-RAT-228`
- **Actor & surfaces:** Coding agent in a governed session · `rattorney` MCP tools or CLI, `ide-adapter` hooks
- **Trigger:** A prompt of the developer arrives in the session
- **Interaction budget:** `1` `read_request` before the first change and `1` `validate_request` before the reply
- **Success criterion:** Every request of the prompt has a reading and a validation with observed evidence, and the reply holds what the last validation names
- **Proof:** `test/session-contract-tool.test.ts` (`WF-RAT-05`), `test/scoped-blocking-question.test.ts` (`WF-RAT-05`), `test/requirement-gate.test.ts` (`WF-RAT-05`), `test/request-holds.test.ts` (`WF-RAT-05`), `test/no-reply-default.test.ts` (`WF-RAT-05`)
- **Connections:** `agents -> rattorney (mcp)`, `ide-adapter -> rattorney (hook)`, `rattorney -> rizzstructions (http)`, `rattorney -> reqcoon (cli)`, `rattorney -> logs (file)`
- **Map view:** `turn`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `read_request` | Record one request per deliverable, with the focus of the work; use `chat` for a turn without a task | Changes are allowed, and the answer names the request ids | Step 2 |
| 2 | Session worktree | Do the work there, and look up the requirements of a tracked file before changing it | Each write passes, or is refused with the rule and the way out | Step 3 |
| 3 | `validate_request` | Give each request a verdict and the evidence you observed | The answer names what the reply has to hold | Step 4 |
| 4 | Reply | Write the reply with these contents | It closes with `ACTION REQUIRED` or `SAFE TO CLOSE` | Done |

- **Recovery & edge branches:**
  - **A write is refused:** The refusal names the missing reading, the primary checkout, the claim of another session or the missing lookup → follow its way out and rejoin Step 2.
  - **Only the developer can decide:** Finish the independent work, then call `clarify_request`; `blockedPaths` limits what waits → the answer starts again at Step 1.
  - **One operation needs an answer first:** Record it with `add_request_hold` → lift it with the answer of the developer, and rejoin Step 2.
  - **The developer may never answer:** Set `onNoReply` on the question or the verdict → the request ends with that default when the session closes or the time is over.
  - **The session closes before Step 3:** Requests without a question end by themselves → the next prompt shows a notice.

```mermaid
stateDiagram-v2
  [*] --> Unread: Prompt arrives
  Unread --> Working: read_request
  Working --> Waiting: clarify_request
  Waiting --> Working: Developer answers
  Working --> Validated: validate_request
  Validated --> [*]: Reply
```

---

## `WF-RAT-06` — Take a task, work through its steps, and hand it off or close it

- **Kind:** `agent`
- **Traces to:** `SRQ-RAT-010`, `SRQ-RAT-182`, `SRQ-RAT-186`, `SRQ-RAT-190`, `SRQ-RAT-210`, `SRQ-RAT-211`, `SRQ-RAT-228`
- **Actor & surfaces:** Coding agent or batch worker · `rattorney` MCP tools or CLI
- **Trigger:** The agent looks for its next task, or the developer names one
- **Interaction budget:** `1` lookup, `1` `claim_task`, `1` `update_task` per focus step and check, and `1` call to hand off or close
- **Success criterion:** The task is closed with passed checks on the landed commits, or it is open again with a handoff that names the next step
- **Proof:** `test/task-focus.test.ts` (`WF-RAT-06`), `test/task-handoff.test.ts` (`WF-RAT-06`), `test/task-landing.test.ts` (`WF-RAT-06`), `test/unvalidated-session-end.test.ts` (`WF-RAT-06`)
- **Connections:** `agents -> rattorney (mcp)`, `rattorney -> rizzstructions (http)`, `rattorney -> logs (file)`
- **Map view:** `batch`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `list_ready_tasks`, `get_task` | Choose a task, and read its body, checks and handoff notes | The list leaves out tasks that wait for a task, a date or a person | Step 2 |
| 2 | `claim_task` | Claim it for this session | The session holds the lease, and the first open focus step is active | Step 3 |
| 3 | `update_task` | Work on the active step, then conclude it with evidence or skip it with a reason | The next step becomes active, in the given order | Step 4 |
| 4 | `update_task` | Record the result of each check | The task shows which checks passed | Step 5a or 5b |
| 5a | `release_task` | Stop here: name the next step, and whether an agent or a person takes over | The task is open again, and the handoff is a note in it | Done |
| 5b | `close_task` | Close it as `completed` after the landing in `WF-RAT-07` and the validation in `WF-RAT-05` | The task is closed | Done |

- **Recovery & edge branches:**
  - **The claim is refused because this machine lacks an ability:** The refusal names the step and the ability → leave the task, or hand it off as in Step 5a.
  - **The claim is refused because a person or another session has the task:** Take another task in Step 1; use `ignoreHandoff` only when the developer says so.
  - **The close is refused:** The answer names the open step, the unvalidated request or the check of another revision → settle it and rejoin Step 5b.
  - **A step after the landing failed:** Repair it, confirm it with `rattorney task confirm-delivery` and a reason → rejoin Step 5b.

---

## `WF-RAT-07` — Commit approved work and land it on `main`

- **Kind:** `dev`
- **Traces to:** `UC-RAT-007`, `SRQ-RAT-023`, `SRQ-RAT-149`, `SRQ-RAT-153`, `SRQ-RAT-161`, `SRQ-RAT-162`, `SRQ-RAT-163`, `SRQ-RAT-164`
- **Actor & surfaces:** Developer or coding agent in a session worktree · `rattorney commit`, `git commit`, `rattorney land`, `rattorney primary realign`
- **Trigger:** The work on the session branch is validated
- **Interaction budget:** `2` commands per commit and `1` `rattorney land`
- **Success criterion:** `origin/main` holds the commits, and the report of the landing names no failed step
- **Proof:** `test/approval-tree.test.ts` (`WF-RAT-07`), `test/commit-msg-gate.test.ts` (`WF-RAT-07`), `test/land-commands.test.ts` (`WF-RAT-07`), `test/land-hooks.test.ts` (`WF-RAT-07`), `test/primary-guard.test.ts` (`WF-RAT-07`)
- **Connections:** `rattorney -> reqcoon (cli)`, `rattorney -> logs (file)`
- **Map view:** `ops`
- **Step commands:** `git commit`, `rattorney commit` -> step 1; `rattorney land` -> steps 2-3

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `rattorney commit approve`, `git commit` | Stage the change, approve the staged content for its request, and commit exactly that | The branch holds the commit, and the worktree is clean | Step 2 |
| 2 | `rattorney land` | Run it once in the session worktree; it checks, rebases, pushes and updates the primary checkout | The base branch holds the commits, on the remote too | Step 3 |
| 3 | Report of the landing | Read it to the end, and run the command it names for each warning | Every step of the landing is done | Done |

- **Recovery & edge branches:**
  - **The commit is refused:** The message names the changed file, the header rule or the duplicate requirement id → correct it and repeat Step 1.
  - **The landing is refused before the push:** Nothing is pushed, and the output names the way out → correct it, commit if files changed, and rejoin Step 2.
  - **The rebase stops on a conflict:** The branch is as before, and a backup ref is kept → rebase by hand, run the tests again, and rejoin Step 2.
  - **The remote does not answer:** Nothing is changed → rejoin Step 2 when it answers again.
  - **An uncommitted file in the primary checkout is in the way:** The push stays, and the file is untouched → its owner commits or moves it, then run `rattorney primary realign --apply`.

---

## `WF-RAT-08` — Install `rattorney` and keep it working

- **Kind:** `ops`
- **Traces to:** `SRQ-RAT-130`, `SRQ-RAT-131`, `SRQ-RAT-156`, `SRQ-RAT-170`, `SRQ-RAT-171`, `SRQ-RAT-172`, `SRQ-RAT-199`, `SRQ-RAT-230`
- **Actor & surfaces:** Operator of a workstation, external worker · `rattorney` CLI, remote service of `rattorney`
- **Trigger:** A new workstation, a new version, a new external worker, or the end of an outage of the remote service
- **Interaction budget:** `1` command per step, and `1` HTTP call per report of a worker
- **Success criterion:** `rattorney doctor` ends with `0`, each worker is visible in `rattorney ui`, and no write waits in the queue
- **Proof:** `test/lifecycle-cli.test.ts` (`WF-RAT-08`), `test/narrow-tokens-supervise.test.ts` (`WF-RAT-08`), `test/worker-status.test.ts` (`WF-RAT-08`), `test/offline-cache.test.ts` (`WF-RAT-08`)
- **Connections:** `registry -> rattorney (file)`, `rattorney -> logs (file)`
- **Map view:** `ops`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `rattorney init --yes` | Install it on a new workstation; run `rattorney update` after an upgrade instead | The configuration, the store and the skills are in place; a second run changes nothing | Step 2 |
| 2 | `rattorney doctor` | Check the installation | One entry per check, and exit code `0` when all pass | Step 3 |
| 3 | `PUT /supervise/workers/<id>` | Let an external worker report its state with its `supervise` token | `rattorney ui` shows the worker, and marks it as stale when reports stop | Step 4 |
| 4 | `rattorney sync` | After an outage, send the writes that waited on this machine | The remote service holds them, and the output names each conflict | Done |

- **Recovery & edge branches:**
  - **A check of the doctor fails:** Its entry names the command that repairs it → run that command and rejoin Step 2.
  - **The service refuses the token (`401`, `403`):** The token is unknown, or it does not cover this route → use the token of the right scope and rejoin Step 3.
  - **The service refuses the report (`400`, `413`):** The last good report stays → correct the named field and rejoin Step 3.
  - **A write conflicts with a newer remote version:** Both versions are kept → settle it with `rattorney conflict resolve`, or in Step 2b of `WF-RAT-04`.
