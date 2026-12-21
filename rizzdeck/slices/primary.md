The primary checkout of the repository is the checkout the sessions land into. It holds the
branch of the base, and a landing that leaves it behind realigns it:

```bash
rattorney primary realign [--apply] [--json]   # move the local base branch onto the remote one
```

The realignment names the uncommitted work of the primary checkout and refuses when it would lose
it; it never touches the work of a session.
