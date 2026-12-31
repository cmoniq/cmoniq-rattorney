**Before you answer**, check every request against its `expected-result` and record the verdict with
the evidence you observed - a command output, a test result, or `unverified`:

```bash
rattorney request validation --session "$RATTORNEY_SESSION_ID" --request "<request-id>" \
  --verdict completed|judgement-needed \
  [--expected-result "<the expected-result sentence>"] \
  --evidence "<what was observed>" \
  [--on-no-reply '{"kind":"accepted|superseded","reason":"...","onSessionEnd":true,"afterHours":24}'] \
  [--paths <a,b>] [--repo <dir>]
```

Omit `--expected-result` unless refining the recorded `expected-result`. For a `judgement-needed`
verdict where not replying or closing the session is a valid outcome, `--on-no-reply` arms a
passive dead-man switch that concludes the request automatically without running side effects.
`--repo` names the checkout that will hold the commit when it is not the one that holds the request. If the validated
paths touch source files inside a project that has `rizzdeck/rizzdeck.json` without updating its
`rizzdeck/`, the validation answer notes it before commit so you can check whether any slice or
trigger needs updating.
