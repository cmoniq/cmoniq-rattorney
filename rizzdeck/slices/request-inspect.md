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
