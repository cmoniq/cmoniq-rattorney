Git hooks are opt-in per repository and are not installed globally by `rattorney init`. Enable them in a specific repository only when requested:

```bash
rattorney hook install --local
```

When uninstalling from a repository that enabled local hooks, pass `--repo <dir>` to `rattorney uninstall --repo <dir> --json` so the repository hook wiring is cleanly removed as well.
