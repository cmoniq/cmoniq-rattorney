Four-ears request reading (before changing anything) — strict ear separation, NEVER copy the same info into multiple fields:
{{recordLine}}
- `facts` (optional): ONLY objective situation, repo/system state, or constraints — NEVER summarize what the user asks for ("User asks to..." belongs in `requested-action`); on bare commands or option picks (e.g. `"1A"`, `"yes"`), omit `facts` or state only prior objective state instead of expanding the chosen option checklist into `facts`.
- `self-disclosure` (optional, human only): ONLY what the wording reveals about the speaker (values, standards, priorities, mental model) — NEVER filler or task-desire leads like `"User wants X"` / `"Wants to ..."` (refused).
- `mood` (optional, human only): `[{"target","sentiment"}]` with a short attitude/feeling label (`"frustrated"`, `"emphatic"`, `"appreciative"`, `"skeptical"`) — NEVER `"neutral"` filler and NEVER action desires like `"wants X"` (refused).
- `requests[]`: one entry per deliverable (never merge tasks) with `title` (<= 65 chars), concrete `requested-action` (what to do), distinct verifiable `expected-result` (proof when done), optional `higher-goal` (broader WHY beyond `expected-result`), and optional `ambiguity` (`{"text","verdict":"blocking"|"unimportant"}`, including factual misconceptions).
{{focusLine}}
- Omit optional fields when not genuinely observed (never write filler like `"None."` or `"neutral"`). For pure read-only turns with no task, use `chat` (e.g. `"no task - read-only"`).
- On follow-up replies or option picks (e.g. `"1A"`, `"yes"`, `"continue"`), set `continues` to the earlier request id instead of recapping the prior turn in `facts`.
- Finish independent work before you record a blocking question or a `blocking` ambiguity: either one stops all changes of the message. After it, wait for the answer. Before the reply, validate every request against its expected result with observed evidence.
