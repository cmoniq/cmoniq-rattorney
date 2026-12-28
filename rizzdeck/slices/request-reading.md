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
