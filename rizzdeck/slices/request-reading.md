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

Here `--json` takes the reading as input. Every `requests[]` entry requires non-empty
`requested-action` and `expected-result`. Omit optional fields (`self-disclosure`, `mood`,
`higher-goal`, `ambiguity`) when not clearly observed - never write `"neutral"` or `"None."` filler.
On prompts with origin `program`, `self-disclosure` and `mood` are human-only and refused (`facts`
and `higher-goal` stay allowed).

A message that asks for no change - a question, a read-only look - takes the chat shortcut, which
needs no validation:

```bash
rattorney request reading --session "$RATTORNEY_SESSION_ID" --chat "no task - read-only" --facts "..."
```
