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
