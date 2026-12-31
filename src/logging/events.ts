/**
 * The names of the steps of rattorney.
 *
 * The family names a step `<program>.<subject>.<outcome>`; the table of the README names the
 * same steps with the moment they are written and the fields they carry.
 */
export const CLI_REFUSED = "rattorney.cli.refused"

/**
 * The prefix of the outcome lines of a call: `rattorney.call.answered`,
 * `rattorney.call.refused` and `rattorney.call.failed`.
 *
 * The outcome line is a line of the archive, and the error output of the command carries
 * the texts of the run - the sink of the error output leaves these lines alone.
 */
export const CALL_EVENTS = "rattorney.call."
/**
 * Prefix of archive-only reservation telemetry events (`rattorney.reservation.ended`,
 * `rattorney.reservation.ready_omitted`): stored in the local structured log and kept off
 * command stderr so successful read/claim commands stay quiet.
 */
export const RESERVATION_EVENTS = "rattorney.reservation."
export const RESERVATION_ENDED = "rattorney.reservation.ended"
export const RESERVATION_READY_OMITTED = "rattorney.reservation.ready_omitted"
export const TASK_REFUSED = "rattorney.task.refused"
export const TASK_WARNED = "rattorney.task.warned"
export const INCIDENT_REFUSED = "rattorney.incident.refused"
export const INCIDENT_WARNED = "rattorney.incident.warned"
export const MEMORY_REFUSED = "rattorney.memory.refused"
export const MEMORY_NOTED = "rattorney.memory.noted"
export const REQUEST_REFUSED = "rattorney.request.refused"
/** A focus call was refused (invalid focus or mandatory task-focus lock violation; SRQ-RAT-175, SRQ-RAT-182). */
export const FOCUS_REFUSED = "rattorney.focus.refused"
/** A write was allowed with a one-time advisory because optional session focus was missing or stale (SRQ-RAT-175). */
export const FOCUS_ADVISED = "rattorney.focus.advised"
/** Prefix of structured IDE hook gate telemetry events (archive-only; omitted from CLI stderr). */
export const GATE_EVENTS = "rattorney.gate."
export const WRITE_GATE_REFUSED = "rattorney.gate.write.refused"
export const WRITE_GATE_ALLOWED = "rattorney.gate.write.allowed"
export const MAIN_GUARD_REFUSED = "rattorney.gate.main_guard.refused"
export const MAIN_GUARD_ALLOWED = "rattorney.gate.main_guard.allowed"
export const PRIMARY_CHECKOUT_REFUSED = "rattorney.gate.primary_checkout.refused"
export const PRIMARY_CHECKOUT_ALLOWED = "rattorney.gate.primary_checkout.allowed"
export const SCOPE_GATE_REFUSED = "rattorney.gate.scope.refused"
export const SCOPE_GATE_ALLOWED = "rattorney.gate.scope.allowed"
export const REQUIREMENT_GATE_REFUSED = "rattorney.gate.requirement.refused"
export const REQUIREMENT_GATE_ALLOWED = "rattorney.gate.requirement.allowed"
export const READ_LIMIT_REFUSED = "rattorney.gate.read_limit.refused"
export const READ_LIMIT_ALLOWED = "rattorney.gate.read_limit.allowed"
/** A request id was accepted after its ISO punctuation was turned into hyphens. */
export const REQUEST_ID_REPAIRED = "rattorney.request_id.repaired"
/** The requirement context of a reading could not be checked - reqcoon did not answer. */
export const REQUIREMENT_CONTEXT_UNCHECKED = "rattorney.requirement.context.unchecked"
export const INPUT_REFUSED = "rattorney.input.refused"
export const COMMIT_REFUSED = "rattorney.commit.refused"
export const OFFLINE_REFUSED = "rattorney.offline.refused"
export const STORE_REFUSED = "rattorney.store.refused"
export const SERVICE_REFUSED = "rattorney.service.refused"
export const UI_REFUSED = "rattorney.ui.refused"
export const UI_HANDOFF_UPDATED = "rattorney.ui.handoff.updated"
export const UI_HANDOFF_CLEARED = "rattorney.ui.handoff.cleared"
export const UI_REQUEST_CLOSED = "rattorney.ui.request.closed"
export const UI_VERIFICATION_UPDATED = "rattorney.ui.verification.updated"
export const UI_CONFLICT_RESOLVED = "rattorney.ui.conflict.resolved"
export const UI_SESSION_FOCUSED = "rattorney.ui.session.focused"
export const UI_SESSION_MESSAGED = "rattorney.ui.session.messaged"
export const PLUGIN_WARNED = "rattorney.plugin.warned"
export const PLUGIN_NOTED = "rattorney.plugin.noted"
/** A check of the plugin could not be carried out and let the work through. */
export const PLUGIN_FAIL_OPEN = "rattorney.plugin.fail_open"
/** The line of a step of the plugin that the tool modules write as text. */
export const PLUGIN_LOGGED = "rattorney.plugin.logged"
/** The setup of the adapter registered the tools of the request contract. */
export const PLUGIN_SETUP_REGISTERED = "rattorney.plugin.setup.registered"
/** The setup of the adapter ended with a warning: the store was not reachable. */
export const PLUGIN_SETUP_WARNED = "rattorney.plugin.setup.warned"
/** The features of the charter could not be read: the defaults took their place. */
export const PLUGIN_FEATURES_FAILED = "rattorney.plugin.features.failed"
/** The charter of the machine could not be read: the adapter could not start. */
export const PLUGIN_CHARTER_FAILED = "rattorney.plugin.charter.failed"
/** The delivery of a notice to the session failed: the session keeps working. */
export const PLUGIN_DELIVERY_FAILED = "rattorney.plugin.delivery.failed"
/** The contract state of the session was published to the service. */
export const PLUGIN_STATE_PUBLISHED = "rattorney.plugin.state.published"
/** The publication of the contract state failed: the phase of the request is missing. */
export const PLUGIN_STATE_FAILED = "rattorney.plugin.state.failed"
/** The record of a session was recovered from the context of the session. */
export const PLUGIN_RECORD_RECOVERED = "rattorney.plugin.record.recovered"
/** The recovery of a record failed: the session has no record to work on. */
export const PLUGIN_RECOVERY_FAILED = "rattorney.plugin.recovery.failed"
/** The prompt of a session was recorded. */
export const PLUGIN_PROMPT_RECORDED = "rattorney.plugin.prompt.recorded"
export const STORE_INIT_WARNED = "rattorney.store.init.warned"
export const STORE_UNREACHABLE = "rattorney.store.unreachable"
export const STORE_REACHABLE = "rattorney.store.reachable"
export const MCP_INIT_WARNED = "rattorney.mcp.init.warned"
export const MCP_WARNED = "rattorney.mcp.warned"
export const SERVICE_WARNED = "rattorney.service.warned"
export const REQFLECT_REFUSED = "rattorney.reqflect.refused"
export const REQFLECT_NOTED = "rattorney.reqflect.noted"
export const HOOK_REFUSED = "rattorney.hook.refused"
export const HOOK_WARNED = "rattorney.hook.warned"
export const HOOK_NOTED = "rattorney.hook.noted"
export const SKILLS_REFUSED = "rattorney.skills.refused"
export const SKILLS_WARNED = "rattorney.skills.warned"
export const SKILLS_NOTED = "rattorney.skills.noted"
export const SKILLS_REGISTRY_WARNED = "rattorney.skills.registry.warned"
export const WORKTREE_CLEANED = "rattorney.worktree.cleaned"
export const WORKTREE_WARNED = "rattorney.worktree.warned"
