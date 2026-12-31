---
name: "use-request-contract"
description: "Record the reading of every message before the work, ask the blocking questions, and validate every request with observed evidence before the answer. The validation is also the approval of the commit."
license: "Apache-2.0"
---

# The request contract

## The reading

**Before you change anything**, record your reading of the message. Emit one `requests[]` entry per
task or deliverable - never merge two tasks into one entry - and give each a `title` of at most 65
characters:

```bash
rattorney request reading --session "$RATTORNEY_SESSION_ID" --json '{
  "facts": "...",
  "self-disclosure": "...",
  "mood": [{"target": "...", "sentiment": "..."}],
  "requests": [{
    "title": "Short explicit headline",
    "requested-action": "...",
    "expected-result": "...",
    "higher-goal": "...",
    "ambiguity": {"text": "...", "verdict": "unimportant"}
  }]
}'
```

Here `--json` takes the reading as input. Keep each four-ears field strictly distinct — never copy
or paraphrase the same content into multiple fields:

- `facts` (optional): ONLY objective situation, repo/system state, or constraints — never summarize
  what the user asks for, and on bare commands or option picks (e.g. `"1A"`, `"yes"`, `"continue"`)
  omit `facts` or state only prior objective state instead of expanding the chosen option's
  checklist into `facts`.
- `self-disclosure` (optional, human prompts only — refused on origin `program`): ONLY what the
  wording reveals about the speaker's values, priorities, or mental model — never filler or
  task-desire leads like `"User wants ..."` / `"Wants to ..."` (both are refused).
- `mood` (optional, human prompts only — refused on origin `program`): short observed attitude
  labels (e.g. `frustrated`, `emphatic`, `appreciative`) — never `"neutral"` filler and never
  desire phrases like `"wants ..."` (both are refused).
- `requests[]`: every entry requires concrete `requested-action` and distinct, verifiable
  `expected-result`; use `continues` on follow-up replies or option picks to link the earlier
  request instead of recapping it in `facts`, `higher-goal` only for broader purpose beyond
  `expected-result`, and `ambiguity` for genuine underspecification or factual misconceptions.
- `focus` (optional, when an ability catalog exists): pass `{"profile": "<name>"}`,
  `{"abilities": ["domain:..."]}`, or `{"none": true}` (for trivial edits) to set session focus
  atomically with the raised requests before editing (or call `focus_work` separately). Without it,
  the project handbooks and craft domains of a finished focus stay; set a focus when the work differs.

Omit optional fields when not clearly observed (filler like `"None."` or `"neutral"` is refused).

A message that asks for no change - a question, a read-only look - takes the chat shortcut, which
needs no validation:

```bash
rattorney request reading --session "$RATTORNEY_SESSION_ID" --chat "no task - read-only" --facts "..."
```

> [!NOTE]
>
> **Precise changes**: Do what was asked; every change needs approval, and a further consideration is stated, not acted on.

## The session

The commands take the session with `--session`; when omitted, `ide-adapter` resolves it from the
environment (`RATTORNEY_SESSION_ID`, `OPENCODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`,
`ANTIGRAVITY_CONVERSATION_ID`, `CODEX_THREAD_ID`) or the current `session/<slug>` worktree branch,
and refuses with an instruction when none matches. Use one session id for the whole conversation.

## Blocking questions

For a **blocking** ambiguity (`"verdict": "blocking"`), record the question and wait for the
developer's answer.

Without `blockedPaths`, a recorded question or `blocking` verdict stops **all** changes of the
message. When only specific repo-relative paths depend on the answer (for example `migrations/`
while importer and documentation edits are independent), pass `blockedPaths` on `ambiguity` or
`clarify_request` (`--blocked-path` on CLI): writes whose resolved repo-relative paths are disjoint
proceed, while writes overlapping `blockedPaths` and uncertain-scope or opaque commands still wait.

```bash
rattorney request clarify --session "$RATTORNEY_SESSION_ID" --request "<request-id>" \
  --question "First clarifying question?" --question "Second clarifying question?" \
  [--blocked-path "migrations/"] \
  [--on-no-reply '{"kind":"accepted|superseded","reason":"...","onSessionEnd":true,"afterHours":24}']
```

When the developer answers, put `continues` on the new request to link it to the earlier one.
Continuing a blocked request in the same session resolves all open questions on it and concludes it
as `superseded` automatically even when `decisions` is omitted; an explicit `decisions` entry
remains valid to state the outcome directly. This reading shows how a clarified request replaces
the original.

```json
{
  "requests": [{
    "title": "Raise the server timeout",
    "continues": "<request-id>",
    "requested-action": "Set the server timeout to 30 seconds",
    "expected-result": "The server timeout is 30 seconds"
  }],
  "decisions": [{"request": "<request-id>", "kind": "superseded"}]
}
```

## The validation

> [!IMPORTANT]
>
> **The validation is the approval of the commit.**
>
> **Before you answer**, check every request against its `expected-result` and record the verdict with
> the evidence you observed - a command output, a test result, or `unverified`:
>
> ```bash
> rattorney request validation --session "$RATTORNEY_SESSION_ID" --request "<request-id>" \
>   --verdict completed|judgement-needed \
>   [--expected-result "<the expected-result sentence>"] \
>   --evidence "<what was observed>" \
>   [--on-no-reply '{"kind":"accepted|superseded","reason":"...","onSessionEnd":true,"afterHours":24}'] \
>   [--paths <a,b>] [--repo <dir>]
> ```
>
> Omit `--expected-result` unless refining the recorded `expected-result`. For a `judgement-needed`
> verdict where not replying or closing the session is a valid outcome, `--on-no-reply` arms a
> passive dead-man switch that concludes the request automatically without running side effects.
> `--repo` names the checkout that will hold the commit when it is not the one that holds the request. If the validated
> paths touch source files inside a project that has `rizzdeck/rizzdeck.json` without updating its
> `rizzdeck/`, the validation answer notes it before commit so you can check whether any slice or
> trigger needs updating.

## The records

```bash
rattorney request status  --session "$RATTORNEY_SESSION_ID"
rattorney request session --session "$RATTORNEY_SESSION_ID" [--reading]
rattorney request open [--session <id>] [--triage]
rattorney request thread  --request "<request-id>"
rattorney request close   --kind accepted|superseded --ids <id1,id2> [--reason "..."]
```

A new reading (other than a chat-only note) automatically accepts earlier requests left unmentioned,
except those with an unanswered blocking question, an unasked `blocking` ambiguity, or a
`judgement-needed` verdict. A chat-only reading leaves unmentioned earlier requests open (applying
only any explicit `decisions` you pass). Leave blocked or `judgement-needed` requests open until the
developer answers or decides; continuing a blocked request via `continues` in the same session
concludes it as `superseded` automatically. A carried `judgement-needed` request blocks validation
of the new work until you record the developer's decision in the reading's top-level `decisions`
array or with `rattorney request close`.

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.
