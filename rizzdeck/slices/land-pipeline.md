While the feature `pipelineWait` is on, the landing waits after the push for the status of the
landed commit and reports it: success, failure or unknown. A source that does not answer is never
a success, and the state of the pipeline never changes the result of the landing.

The repository names the source and the bound of the wait in `.rattorney/pipeline.json`:

```json
{
  "wait_seconds": 60,
  "poll_seconds": 5,
  "source": { "kind": "command", "command": "my-status-command {commit} {context}" },
  "checks": [{ "context": "build", "label": "the build" }]
}
```

The source is either a command that prints the state of the status on its first line and the
reason of a failure on the other lines, or the commit status of a forge - the URL of the source
names the place, and `{owner}`, `{name}`, `{repository}`, `{commit}` and `{context}` are filled in.

The feature is off by default; the developer turns it on with:

```bash
rattorney config feature pipelineWait true
```
