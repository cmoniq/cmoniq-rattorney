The repository declares the rules of the commit header in `.rattorney/commit-format.json`, and the
`commit-msg` hook refuses a message that breaks them. Read the declared rules before you write a
message - never guess the syntax:

```bash
rattorney config show --json                          # commit_format: the declared rules
rattorney hook commit-msg --commit <sha> [--repo <dir>]   # check the message of a commit
```
