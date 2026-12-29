The approval is your validation of the request: `rattorney request validation` binds the tree and the
paths of the request, and the `pre-commit` hook refuses a commit the validation does not cover.

```bash
git add <paths...>
rattorney commit show --request "<request-id>" -- <paths...>     # the exact diff the approval covers
rattorney request validation --session "$RATTORNEY_SESSION_ID" --request "<request-id>" \
  --verdict completed --expected-result "..." --evidence "<what was observed>" --paths <a,b>
git commit -m "<message>" -- <paths...>
```

A request that is already validated covers a further commit of the same work with
`rattorney commit approve --request "<request-id>" -- <paths...>`.

`rattorney commit show` masks secret-shaped values as `[REDACTED]` for display only (files and the
Git tree stay unchanged) and prints a warning when masking occurred — inspect the underlying files
before approving.
