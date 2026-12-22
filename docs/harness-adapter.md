# Harness Adapter Contract

`request-contract-attorney` is harness-agnostic. The core (`src/core/`), charter (`src/charter/`), store (`src/store/`), git hooks (`src/hooks/`), and CLI (`src/cli/`) have zero dependency on OpenCode or any other agent runtime.

## Option A — Standalone CLI Integration (Zero Code)

Any AI coding agent with shell access (Claude Code, Codex, Cursor, Antigravity, custom scripts) can run `rattorney` directly:
1. Install standalone git hooks: `rattorney hook install` (or `--local`).
2. Give the agent the skills of the configuration: `rattorney skills sync` writes them into the skill folder of the IDE (see [The skills of rattorney](skills.md)), and `rattorney skills render` prints them.
3. Set `RATTORNEY_SESSION_ID` in the agent's shell environment.
4. The agent uses `rattorney request ...` and `rattorney commit show|approve`.

## Option B — Thin Runtime Adapter (Programmatic)

A harness with lifecycle hooks (such as OpenCode V2) wraps `RequestContractEngine` + `CouchDBStore`:

```ts
import {
  CouchDBStore,
  RequestContractEngine,
  loadCharter,
  loadConfig,
  setupOpenCodeAdapter,
} from "@cmoniq/cmoniq-rattorney"
```

### Responsibilities of a Thin Adapter
1. **Prompt arrival:** call `engine.recordPrompt({ session, prompt, repo })`. The questions of the earlier requests stay open: only the agent records the resolution of a question (D25), never the arrival of a message.
2. **System context injection:** inject active record id, unvalidated request intents (`expected-result`), earlier open requests with the question that waits for an answer, and the instruction of the phase - the charter of the machine in full (`buildInstruction(phase, recordId, loadCharter())`), because the charter is the only source of the rules (D18).
3. **Expose the operations:** the seven of the request contract (`read_request`, `clarify_request`, `validate_request`, `list_session_requests`, `get_request_thread`, `list_open_requests`, `close_requests` - or let the agent call `rattorney request ...`), the thirteen of the work (`list_tasks`, `list_ready_tasks`, `get_task`, `get_task_history`, `list_incidents`, `get_incident`, `create_task`, `claim_task`, `release_task`, `update_task`, `close_task`, `report_incident`, `update_incident`) and the four of the memories (`add_memory`, `list_memories`, `get_memory`, `search_memories`). The rules of the work live in the engine, so every face of the attorney refuses alike - see [The work of the attorney](work.md).
4. **Before mutating tool calls:**
   - Call `engine.checkGate({ session, tool, input, toolStyle: "tools" })`.
   - Call `engine.checkScope({ session, repo, paths })` using `extractWrittenPaths(tool, input)`.
   - **D14 contract:** catch store errors (`StoreUnavailableError`) and fail **open with a warning** — NEVER catch or swallow the harness's own permission-denial errors!
5. **After mutating tool calls:** call `engine.recordWrittenPaths(session, repoRelativePaths)`.
   The paths of parallel write calls are merged under concurrency: the writers of a record run
   one after the other inside the client, and the record is written under the revision it was
   read at, so no path of a parallel batch is lost.
6. **Turn idle / interruption:** capture the final assistant answer with `engine.recordResponse(...)`, call `engine.markUnconfirmed(session)` if unanswered, or `engine.markInterrupted(...)` on aborted/failed turns.
7. **UI status (optional):** publish session phase counts (`phaseOfRequest`) to the harness UI (e.g. OpenCode's `lib/harness-status.ts`).

The earlier OpenCode V2 reference adapter (`src/adapters/opencode.ts`) has been retired in favour of `08_devOps_projects/ide-adapter`.

## The switch of OpenCode onto the ide adapter

OpenCode does not need the adapter of step 3 any more: the ide adapter plugin loads the
hooks of the registry (`createDefaultSessionContractTool`, `createDefaultReadBudgetTool`),
and the tools of the contract come from the MCP server of rattorney. What that means for
the adapter, and how the server learns the session of a call, is written down in
[The switch of OpenCode onto the MCP server of rattorney](opencode-mcp-switch.md).
