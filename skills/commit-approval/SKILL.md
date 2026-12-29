---
name: "commit-approval"
description: "Approve and make a git commit through the rattorney gate: the approval covers the exact tree and paths, and the hooks refuse every other commit and every push the ledger does not hold."
license: "Apache-2.0"
---

# The commit approval

## The approval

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

## The rules of a commit

**Always pass the paths.** The approval covers the paths it names, not the whole index - that keeps the
work of another session, staged in the same clone, out of the commit. A change after the approval is
caught, because the approval holds the tree.

**Always pass the message.** A bare `git commit` opens an editor that fails after the hook has spent the
approval; the next attempt is then refused with "There is no approval for this commit".

Never bypass the hooks: `--no-verify` is not an option, and a refusal is not a reason to commit without
the approval.

## The ledger and the push

Only content the approval ledger holds may be pushed; the `pre-push` hook refuses the rest.
Attest an existing or manually rebased commit directly in the ledger (use `commit approve --from` only for a pre-merge approval token):

```bash
rattorney commit attest --sha "<sha>" --request "<request-id>" [--session "<session-id>"]
rattorney commit approve --from "<tip-sha>" [--request "<request-id>"]
rattorney commit check-ledger [--sha <sha>]
rattorney commit check-tree --tree <sha>
```

## The hooks

```bash
rattorney hook install [--local] [--no-seed] [--commit-msg | --no-commit-msg]
```

The hooks are `pre-commit`, `post-commit`, `pre-merge-commit` and `pre-push`; `--local` installs them
into the current repository only.
