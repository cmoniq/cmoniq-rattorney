The close was refused because the delivery of the task is not at `close`. When the task landed and
waits for the delivery step `activate` because a post-landing step failed (`rattorney task show <id>`
names `delivery.next`), repair the failed step by hand and check that `wotter status` shows every
target current. Then record the repair and close the task:

```bash
rattorney task confirm-delivery <id> --reason "<what was repaired>"
rattorney task close <id>
```

The repair, the check of `wotter status`, the confirmation and the close are one sequence, and the
task waits for its delivery until the close succeeds. `--force` does not close such a task, and the
delivery record is never written by hand. A task that waits for an earlier step (`verify`, `land`)
still needs that step.
