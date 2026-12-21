Only content the approval ledger holds may be pushed; the `pre-push` hook refuses the rest. A landing into
another branch names the tree of the branch tip, so the ledger still matches after a rebase:

```bash
rattorney commit approve --from "<tip-sha>" [--request "<request-id>"]
rattorney commit check-ledger [--sha <sha>]
rattorney commit check-tree --tree <sha>
```
