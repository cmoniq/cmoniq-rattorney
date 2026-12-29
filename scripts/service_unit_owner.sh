#!/bin/bash
# service_unit_owner.sh - keep the service owner in the tools registry in step with a systemd user unit.
#
# Source it from the `install_systemd_unit.sh` of a tool. The tools registry names one owner per
# service, so that every other program asks that owner instead of starting a second process.
# The last argument names the field of the owner: `serviceOwner` (default) for the service of the
# tool, `uiServiceOwner` for a page that is a second service of the tool.
#
# Each tool with `scripts/install_systemd_unit.sh` ships a synced copy at
# `scripts/service_unit_owner.sh` so standalone repositories work without `08_devOps_projects/lib/`.

service_unit_owner_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# record_service_owner <node> <tool> <owner as JSON> [<field>]
record_service_owner() {
	local tool_root
	tool_root="$(cd "${service_unit_owner_dir}/.." && pwd)"
	"$1" --input-type=module -e '
		import { existsSync } from "node:fs"
		import { dirname, join } from "node:path"
		import { pathToFileURL } from "node:url"
		const [toolRoot, helperDir, tool, owner, field] = process.argv.slice(1)
		const monorepoCandidates = [
			join(toolRoot, "..", "cmoniq-config", "dist", "src", "index.js"),
			join(helperDir, "..", "cmoniq-config", "dist", "src", "index.js"),
		]
		let entry = monorepoCandidates.find((candidate) => existsSync(candidate))
		let cursor = toolRoot
		while (!entry) {
			const installed = join(cursor, "node_modules", "@cmoniq", "cmoniq-config", "dist", "src", "index.js")
			if (existsSync(installed)) {
				entry = installed
				break
			}
			const parent = dirname(cursor)
			if (parent === cursor) break
			cursor = parent
		}
		if (!entry) {
			throw new Error(`Could not locate @cmoniq/cmoniq-config from ${toolRoot}`)
		}
		const { cmoniqToolsPath, setCmoniqServiceOwner } = await import(pathToFileURL(entry).href)
		setCmoniqServiceOwner(cmoniqToolsPath(process.env), tool, JSON.parse(owner), field)
	' "${tool_root}" "${service_unit_owner_dir}" "$2" "$3" "${4:-serviceOwner}"
}

# record_unit_as_owner <node> <tool> <unit without .service> [<field>]
record_unit_as_owner() {
	record_service_owner "$1" "$2" "{\"kind\":\"systemd-user\",\"unit\":\"$3.service\"}" "${4:-serviceOwner}"
}

# remove_service_unit <node> <tool> <unit without .service> [<field>] - stop and delete the unit; the tool owns its service again.
remove_service_unit() {
	local unit_file="${HOME}/.config/systemd/user/$3.service"
	if [[ ! -f "${unit_file}" ]]; then
		printf 'there is no unit to remove: %s\n' "${unit_file}" >&2
		return 1
	fi
	systemctl --user disable --now "$3.service"
	rm -- "${unit_file}"
	systemctl --user daemon-reload
	record_service_owner "$1" "$2" '{"kind":"tool"}' "${4:-serviceOwner}"
	printf 'the unit %s.service was removed; %s owns its service again\n' "$3" "$2"
}
