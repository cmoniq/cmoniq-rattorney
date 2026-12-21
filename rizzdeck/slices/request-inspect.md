```bash
rattorney request status  --session "$RATTORNEY_SESSION_ID"
rattorney request session --session "$RATTORNEY_SESSION_ID" [--reading]
rattorney request open
rattorney request thread  --request "<request-id>"
rattorney request close   --kind accepted|superseded --ids <id1,id2> [--reason "..."]
```

A new reading automatically accepts earlier requests left unmentioned, except those with an
unanswered blocking question, an unasked `blocking` ambiguity, or a `judgement-needed` verdict. Leave these open until the developer
answers or decides. A carried `judgement-needed` request blocks validation of the new work until
you record the developer's decision in the reading's top-level `decisions` array or with
`rattorney request close`.
