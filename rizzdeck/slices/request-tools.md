The same steps as agent tools: `read_request`, `clarify_request`, `validate_request`,
`list_session_requests`, `get_request_thread`, `list_open_requests` and `close_requests`.
`validate_request` accepts either a single `request`/`verdict` or a batch `validations: [{ request, verdict, evidence }]`
array (omit `expected-result` unless refining the recorded text).
