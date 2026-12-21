Only content the approval ledger holds may be pushed; the `pre-push` hook refuses the rest.
Attest an existing or manually rebased commit directly in the ledger (use `commit approve --from` only for a pre-merge approval token):

```bash
rattorney commit attest --sha "<sha>" --request "<request-id>" [--session "<session-id>"]
rattorney commit approve --from "<tip-sha>" [--request "<request-id>"]
rattorney commit check-ledger [--sha <sha>]
rattorney commit check-tree --tree <sha>
```
