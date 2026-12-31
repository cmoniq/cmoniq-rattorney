import type { WorkEngine } from "../core/work-engine.js"
import { buildIncidentTriageSummaries } from "../core/incident-triage.js"
import { summarizeIncidentWithWarnings } from "../core/incident-open-tasks.js"
import type { IncidentSeverity, IncidentStatus } from "../core/work-model.js"
import { summarizeIncident } from "../core/work-summary.js"
import type { Store } from "../store/types.js"
import { boolFlag, listFlag, parseArgs, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"
import { readCreateTagsFlag, readFilterTagsFlag, readUpdateTagFlags } from "./tag-flags.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { usageRefusal, unknownValueRefusal, notFoundRefusal, failedRefusal, missingFlagRefusal, nearestId } from "../logging/refusal-message.js"
import { INCIDENT_REFUSED, INCIDENT_WARNED } from "../logging/events.js"

/**
 * The `rattorney incident` command group.
 *
 * An incident is a problem under investigation: it is opened with a severity, it is moved
 * through `investigating`, `mitigated` and `resolved`, and it may name the task that
 * remediates it.
 */

export interface IncidentCommandDeps {
  engine: WorkEngine
  store?: Store
}

const INCIDENT_SEVERITIES: IncidentSeverity[] = ["low", "medium", "high", "critical"]
const INCIDENT_STATUSES: IncidentStatus[] = ["open", "investigating", "mitigated", "resolved"]

/** Run the `incident` command group. */
export async function runIncidentCommand(
  sub: string | undefined,
  argv: string[],
  deps: IncidentCommandDeps,
): Promise<number> {
  const { flags, multi, positional } = parseArgs(splitJsonFlag(argv).argv)
  const engine = deps.engine

  if (!sub) {
    reportRefusal(usageRefusal("incident", "rattorney incident <open|list|show|update> [options]"), INCIDENT_REFUSED)
    return 2
  }

  if (sub === "open") {
    const project = strFlag(flags, "project")
    const title = strFlag(flags, "title")
    const severity = (strFlag(flags, "severity") ?? "medium") as IncidentSeverity
    if (!project || !title) {
      reportRefusal(usageRefusal("incident open", "rattorney incident open --project <id> --title \"<title>\" [--severity low|medium|high|critical] [--evidence \"...\"]"), INCIDENT_REFUSED)
      return 2
    }
    if (!INCIDENT_SEVERITIES.includes(severity)) {
      reportRefusal(unknownValueRefusal("severity", severity, INCIDENT_SEVERITIES), INCIDENT_REFUSED)
      return 2
    }
    const tagsFlag = readCreateTagsFlag(flags, multi, "incident open")
    if (!tagsFlag.ok) {
      reportRefusal(tagsFlag.error, INCIDENT_REFUSED)
      return 2
    }
    const res = await engine.createIncident({
      project,
      title,
      severity,
      ...(strFlag(flags, "evidence") !== undefined ? { evidence: strFlag(flags, "evidence") } : {}),
      ...(tagsFlag.provided ? { tags: tagsFlag.tags } : {}),
    })
    if (res.violations?.length) reportInputRefusals(res.violations)
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal("opening the incident", res.detail ?? "The store did not accept the incident."), INCIDENT_REFUSED)
      return 1
    }
    printResult(JSON.stringify(summarizeIncident(res.value), null, 2))
    return 0
  }

  if (sub === "list") {
    const statuses = listFlag(flags, "status")
    for (const status of statuses) {
      if (!INCIDENT_STATUSES.includes(status as IncidentStatus)) {
        reportRefusal(unknownValueRefusal("incident status", status, INCIDENT_STATUSES), INCIDENT_REFUSED)
        return 2
      }
    }
    const filterTags = readFilterTagsFlag(flags, multi)
    const incidents = await engine.listIncidents({
      ...(strFlag(flags, "project") ? { project: strFlag(flags, "project") } : {}),
      ...(filterTags.length > 0 ? { tags: filterTags } : {}),
    })
    const filtered = statuses.length
      ? incidents.filter((incident) => statuses.includes(incident.status))
      : incidents
    const payload =
      boolFlag(flags, "triage") && deps.store
        ? await buildIncidentTriageSummaries(deps.store, filtered)
        : filtered.map(summarizeIncident)
    printResult(JSON.stringify(payload, null, 2))
    return 0
  }

  if (sub === "show") {
    const id = positional[0]
    if (!id) {
      reportRefusal(usageRefusal("incident show", "rattorney incident show <id>"), INCIDENT_REFUSED)
      return 2
    }
    const incident = await engine.getIncident(id)
    if (!incident) {
      const known = await engine.listIncidents()
      const nearest = nearestId(id, known.map((entry) => entry.id))
      reportRefusal(
        notFoundRefusal(
          "incident",
          id,
          "the incidents of this store",
          nearest,
          nearest === undefined ? undefined : `rattorney incident show ${nearest}`,
        ),
        INCIDENT_REFUSED,
      )
      return 1
    }
    printResult(JSON.stringify(incident, null, 2))
    return 0
  }

  if (sub === "update") {
    const id = positional[0]
    if (!id) {
      reportRefusal(usageRefusal("incident update", "rattorney incident update <id> [--status investigating|mitigated|resolved] [--evidence \"...\"] [--root-cause \"...\"] [--link-task <taskId>]"), INCIDENT_REFUSED)
      return 2
    }
    const status = strFlag(flags, "status") as IncidentStatus | undefined
    if (status !== undefined && !INCIDENT_STATUSES.includes(status)) {
      reportRefusal(unknownValueRefusal("incident status", status, INCIDENT_STATUSES), INCIDENT_REFUSED)
      return 2
    }
    const evidence = strFlag(flags, "evidence")
    const rootCause = strFlag(flags, "root-cause")
    const linkTask = strFlag(flags, "link-task")
    const tagFlags = readUpdateTagFlags(flags, multi, "incident update")
    if (!tagFlags.ok) {
      reportRefusal(tagFlags.error, INCIDENT_REFUSED)
      return 2
    }
    if (
      status === undefined &&
      evidence === undefined &&
      rootCause === undefined &&
      linkTask === undefined &&
      !tagFlags.provided
    ) {
      reportRefusal(
        missingFlagRefusal(
          "incident update",
          "one of --status, --evidence, --root-cause, --link-task, --tags, --clear-tags, --add-tag, or --remove-tag",
          "The command was called without the value that says what changes.",
          "  rattorney incident update <id> --status investigating",
        ),
        INCIDENT_REFUSED,
      )
      return 2
    }

    const patch: Parameters<typeof engine.updateIncident>[1] = {}
    if (status !== undefined) patch.status = status
    if (evidence !== undefined) patch.evidence = evidence
    if (rootCause !== undefined) patch.rootCause = rootCause
    if (tagFlags.provided) {
      if (tagFlags.tags !== undefined) patch.tags = tagFlags.tags
      if (tagFlags.addTags !== undefined) patch.addTags = tagFlags.addTags
      if (tagFlags.removeTags !== undefined) patch.removeTags = tagFlags.removeTags
    }
    const updated = await engine.updateIncident(id, patch)
    if (updated.violations?.length) reportInputRefusals(updated.violations)
    if (!updated.ok || !updated.value) {
      if (updated.reason === "not-found") {
        const known = await engine.listIncidents()
        const nearest = nearestId(id, known.map((entry) => entry.id))
        reportRefusal(
          notFoundRefusal("incident", id, "the incidents of this store", nearest),
          INCIDENT_REFUSED,
        )
        return 1
      }
      reportRefusal(failedRefusal(`updating the incident ${id}`, updated.detail ?? "The store did not accept the change."), INCIDENT_REFUSED)
      return 1
    }

    let incident = updated.value
    if (linkTask !== undefined) {
      const linked = await engine.linkIncidentTask(id, linkTask)
      if (!linked.ok || !linked.value) {
        reportRefusal(failedRefusal(`linking the task ${linkTask} to the incident ${id}`, linked.detail ?? "The store did not accept the link."), INCIDENT_REFUSED)
        return 1
      }
      incident = linked.value
    }
    const openTasks = status === "resolved" ? await engine.findOpenRemediationTasks(incident) : []
    const payload = summarizeIncidentWithWarnings(incident, openTasks)
    if (payload.warning) reportWarning(payload.warning, INCIDENT_WARNED)
    printResult(JSON.stringify(payload, null, 2))
    return 0
  }

  // Every subcommand of the group is answered above: the level model refuses a word the
  // incident group does not know before the dispatch.
  return 2
}
