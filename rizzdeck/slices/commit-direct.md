The approval names the exact tree and paths of the commit, and the `pre-commit` hook refuses a commit
no approval covers. Approve only what the developer approved:

```bash
git add <paths...>
rattorney commit show -- <paths...>        # the exact diff the approval covers
rattorney commit approve -- <paths...>
git commit -m "<message>" -- <paths...>
```

`rattorney commit show` masks secret-shaped values as `[REDACTED]` for display only (files and the
Git tree stay unchanged) and prints a warning when masking occurred — inspect the underlying files
before approving.
