For a **blocking** ambiguity (`"verdict": "blocking"`), record the question and wait for the
developer's answer.

A recorded question and a `blocking` verdict each stop **all** changes of the message, not only those
of their request. When the message holds work that does not depend on the answer, leave the
ambiguity out of the reading, finish and validate that work, and record the question after it.

```bash
rattorney request clarify --session "$RATTORNEY_SESSION_ID" --request "<request-id>" \
  --question "First clarifying question?" --question "Second clarifying question?"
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
