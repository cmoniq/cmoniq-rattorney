The same steps as agent tools: `read_request`, `clarify_request`, `validate_request`,
`list_session_requests`, `get_request_thread`, `list_open_requests` (supports opt-in `triage: true`), `close_requests`, and
(when an ability catalog exists and `rattorney` owns focus) `focus_work` (`profile`, `abilities`,
or `none: true`; `read_request` also accepts optional `focus`). While several requests are open, name the one
you work on now with `focus_work({ requests: ["<id>"] })`: it keeps the abilities of the focus.
`validate_request` accepts either a single `request`/`verdict` or a batch `validations: [{ request, verdict, evidence, onNoReply? }]`
array with one entry per request that holds all of its evidence (omit `expected-result` unless refining the recorded text;
`judgement-needed` validations and `clarify_request` accept optional passive `onNoReply`).
