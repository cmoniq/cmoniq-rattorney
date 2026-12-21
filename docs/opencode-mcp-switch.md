# The switch of OpenCode onto the MCP server of rattorney

Decision (b) of 2026-12-13: the OpenCode harness moves onto the one ide-adapter plugin. Until
then, OpenCode reaches rattorney through the harness plugin `plugins/request-contract.ts`,
which loads the OpenCode adapter of rattorney (`src/adapters/opencode.ts`) - an adapter that
bypasses the registry, although rattorney is registered with the ide hooks
`createDefaultSessionContractTool` and `createDefaultReadBudgetTool`.

After the switch, OpenCode gets the tools of the contract from the MCP server of rattorney
(`rattorney mcp`), the way Antigravity gets them. This note says what the registered hooks
and the MCP server cover today, how the server learns the session of a call, and what stays
in `src/adapters/opencode.ts`.

## What the registered ide hooks cover

The two hooks of the registry are the hooks of the contract: they are the same code as the
ones the OpenCode adapter builds for itself, with the dependencies of the machine instead of
the ones of the plugin.

| What the adapter did on the events | Who does it now |
| :--- | :--- |
| The contract gate: `checkGate` before every write | The registered hook (`createDefaultSessionContractTool`) |
| The refusals of the gate, with the way out | The registered hook - and the refusal names the session of the call, because the tools of the contract are called over MCP |
| The scope check, the main-branch guard and the checkout guard | The registered hook |
| The publication of the contract state to rizzstructions | The registered hook - with the facts about the requirements of the workspace (`registered`, `searched`, `projects`) |
| The read budget: the countdown and the refusal past the limit | The registered hook (`createDefaultReadBudgetTool`) |
| The proof that the agent looked at the requirements in this turn | The registered hook - it sees the requirement search and keeps the proof in the state directory, where the MCP server reads it |

The proof of the coverage: `test/ide-hooks-coverage.test.ts` loads the two factories that the
registry names, drives them with the events of an OpenCode session through the ide adapter,
and watches the gate refuse, the refusal name the way out and the session, the state of the
contract reach the service, and the reads past the limit be refused.

## What the MCP server offers

The server offers the seven tools of the contract - `read_request`, `clarify_request`,
`validate_request`, `list_session_requests`, `get_request_thread`, `list_open_requests` and
`close_requests` - with the arguments and the answers of the native tools of the adapter.

Both faces call one implementation (`src/adapters/request-tool-core.ts`): the schemas, the
answers, the refusals and the texts live there, so a face cannot drift from the other. The
proof of the parity: `test/request-tool-parity.test.ts` runs the same calls through the
OpenCode adapter and through the MCP server and compares the answers.

The server adds the session to the tools that work on the session of the call, and the
prompt to `read_request` (the server is not the IDE and does not hold the context of the
session: the prompt opens the record when there is none).

## How the server learns the session of a call

The chain, from the strongest to the weakest:

1. **the argument** - the call names the session (`session` in the schema). The refusal of
   the gate names the session of the call, so an agent that hit the gate knows the id and
   passes it with the next call.
2. **the environment** - `RATTORNEY_SESSION_ID` (or `OPENCODE_SESSION_ID`) names the
   session of a server that is started per session.
3. **the workspace** - the records of the store know which session wrote in the checkout the
   server runs in, and the newest of them is the session that is talking. OpenCode starts a
   local MCP server with the working directory of the workspace, so the server of a session
   finds the records of that workspace and with them the session.
4. **the fallback** - the session the server was started with (`--session`, `antigravity` by
   default).

The proof: `test/mcp-session-resolution.test.ts` records the message of Simon through the
hook of an OpenCode session and then reads with the MCP server - without naming a session -
and the reading lands in the record of that session.

When a global MCP server starts outside the session's workspace (for example, a desktop IDE
spawning `rattorney mcp` from a non-repo directory), `withMcpSessionCheckout` resolves the
workspace checkout from the offline outbox locker or, when online, from the `repo` stamped on
the session's governing message in the store so reqcoon prefix validation and the `SRQ-RAT-187`/
`SRQ-RAT-188` requirement gate stay aligned with the real workspace (`test/mcp-cross-checkout.test.ts`).

## What stays in `src/adapters/opencode.ts`

Nothing of it runs in OpenCode after the switch: the harness plugin loads the program of the
ide adapter with the hooks of the registry, and the OpenCode adapter is not loaded. The file
stays in the tree as the reference implementation of the adapter contract (the harness
adapter contract points to it), and it keeps serving the IDEs that do not go through the
registry.

The pieces of the adapter that the registered hooks and the MCP server do **not** cover, and
that the switch therefore has to provide somewhere else:

| The piece of the adapter | Where it has to live after the switch |
| :--- | :--- |
| The system context of the session (the active record, the unvalidated intents, the open questions, the instruction of the phase) | The rizzstructions service - it reads the published contract state and holds the instructions |
| The recording of the final answer, the marking of the unanswered turn and the repair of the compliance | The ide interface (`session.end`) or the service - the registered hooks do not handle the end of a turn |
| The status of the session in the UI of the IDE | The harness of OpenCode |
| The resolution of the checkout of the session (the worktree of the session, not the directory of the plugin) | The ide interface - the events of OpenCode carry no directory of the session, so the hook resolves the checkout of the plugin |

The last row is the one that needs attention before the switch: a session that works in a
worktree would have its writes attributed to the checkout of the plugin, and the checkout
guard would hold them back.

## The routes of a prompt

Two routes carry a prompt of OpenCode to rattorney, and both of them are supported:

- **the registry route** - the live one. The harness plugin `plugins/cmoniq-ide-adapter.js`
  loads the program of the ide adapter with the tools that the installed registry
  (`~/.config/cmoniq/cmoniq-tools.json`) names for rattorney:
  `createDefaultSessionContractTool` and `createDefaultReadBudgetTool`.
- **the adapter route** - the OpenCode adapter of rattorney (`src/adapters/opencode.ts`), which
  registers the same tools itself. It is the reference implementation of the adapter contract and
  the route of the IDEs that do not go through the registry.

A prompt of origin `program` - a prompt that a program sent, not Simon - is on record exactly
once on both routes, and it leaves the session as it was: the contract state, the phase and the
requirement search of the turn stay untouched, and the reads that are left stay as they were.

| What a route does with a prompt of origin `program` | The registry route | The adapter route |
| :--- | :--- | :--- |
| The message of the prompt is on record | yes | yes |
| The contract state, the phase and the requirement search of the turn | untouched | untouched |
| The budget of the reads | untouched | untouched |
| The reply of the previous turn | not captured | not captured - a prompt of Simon captures it |

The shared contract tool knows the origin of the prompt: `session-contract-tool.ts` records the
message of a prompt of a program and returns before it touches the state of the session
(SRQ-RAT-177). The adapter route used to drop such a prompt before the tool saw it - the early
return of `opencode-hook-session.ts`, the guard against the double route while the harness still
ran a plugin of its own. The guard is gone with the second plugin, and the adapter route records
the message of the program prompt like the registry route does.

The proof: `test/program-prompt-routes.test.ts` drives both routes with the events of an OpenCode
session - the registry route through the program of the ide adapter, the adapter route through its
own hooks - in a session that is blocked and in a session that carries its reading, and watches the
message of the program prompt on record exactly once, the governing message unchanged, the gate
refusing (or allowing) as before and the reads that are left as they were.

The evidence that the test holds the adapter route: with the early return in place, the two tests
of the adapter route fail with "the message of the program prompt is on record exactly once" - the
adapter route recorded no program message at all. The tests of the registry route pass in both
states: the live route was never affected.
