For a **blocking** ambiguity (`"verdict": "blocking"`), record the question and wait for the
developer's answer.

```bash
rattorney request clarify --session "$RATTORNEY_SESSION_ID" --request "<request-id>" \
  --question "First clarifying question?" --question "Second clarifying question?"
```

When the developer answers, put `continues` on the new request to link it to the earlier one.
A continuation or an explicit decision resolves all open questions on that request. This reading
shows how a clarified request replaces the original.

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
