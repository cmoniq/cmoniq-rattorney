#!/bin/bash
# install_systemd_unit.sh - install the user systemd unit for the rattorney Task Overview UI.
#
# Usage:
#   install_systemd_unit.sh [--host <h>] [--port <p>] [--unit <name>]
#                            [--entry <path>] [--node <path>]
#                            [--no-start] [--print-unit] [--remove] [--help]
set -euo pipefail

readonly DEFAULT_UNIT_NAME="rattorney-ui"
readonly DEFAULT_HOST="127.0.0.1"
readonly DEFAULT_PORT="4175"
readonly RESTART_DELAY_SECONDS="5"
readonly DEFAULT_QUOTAPUS_REMOTE_ENV="%h/.config/quotapus/remote.env"
readonly KNOWN_ARGS="--host <h>, --port <p>, --unit <name>, --entry <path>, --node <path>, --no-start, --print-unit, --remove, --help"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${script_dir}/../../lib/service_unit_owner.sh"
tool_root="$(cd "${script_dir}/.." && pwd)"

host="${DEFAULT_HOST}"
port="${DEFAULT_PORT}"
unit_name="${DEFAULT_UNIT_NAME}"
entry_path="${tool_root}/dist/src/cli/main.js"
node_path="$(command -v node || true)"
start_it="yes"
print_it="no"
remove_it="no"

usage() {
	printf 'Usage:\n'
	printf '  install_systemd_unit.sh [--host <h>] [--port <p>] [--unit <name>]\n'
	printf '                           [--entry <path>] [--node <path>]\n'
	printf '                           [--no-start] [--print-unit] [--remove] [--help]\n'
}

refuse_unknown_argument() {
	printf 'REFUSED: install_systemd_unit.sh does not know the argument "%s".\n' "$1" >&2
	printf 'The known arguments are: %s\n' "${KNOWN_ARGS}" >&2
	printf 'The way out:\n' >&2
	printf '  install_systemd_unit.sh --help\n' >&2
	exit 2
}

refuse_missing_value() {
	printf 'REFUSED: the argument "%s" needs a value, but the command line ended.\n' "$1" >&2
	printf 'The way out:\n' >&2
	printf '  install_systemd_unit.sh %s <value>\n' "$1" >&2
	exit 2
}

while [[ $# -gt 0 ]]; do
	case "$1" in
	--host) [[ $# -ge 2 ]] || refuse_missing_value "$1"; host="$2"; shift 2 ;;
	--port) [[ $# -ge 2 ]] || refuse_missing_value "$1"; port="$2"; shift 2 ;;
	--unit) [[ $# -ge 2 ]] || refuse_missing_value "$1"; unit_name="$2"; shift 2 ;;
	--entry) [[ $# -ge 2 ]] || refuse_missing_value "$1"; entry_path="$2"; shift 2 ;;
	--node) [[ $# -ge 2 ]] || refuse_missing_value "$1"; node_path="$2"; shift 2 ;;
	--no-start) start_it="no"; shift ;;
	--print-unit) print_it="yes"; shift ;;
	--remove) remove_it="yes"; shift ;;
	--help) usage; exit 0 ;;
	*) refuse_unknown_argument "$1" ;;
	esac
done

if [[ ! "${port}" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
	printf 'REFUSED: --port must be an integer between 1 and 65535 (received "%s").\n' "${port}" >&2
	printf 'The way out:\n' >&2
	printf '  install_systemd_unit.sh --port %s\n' "${DEFAULT_PORT}" >&2
	exit 2
fi

case "${host}" in
127.0.0.1|::1|localhost) ;;
*)
	printf 'REFUSED: --host must be a loopback address (127.0.0.1, ::1, or localhost; received "%s").\n' "${host}" >&2
	printf 'The way out:\n' >&2
	printf '  install_systemd_unit.sh --host %s\n' "${DEFAULT_HOST}" >&2
	exit 2
	;;
esac

if [[ -z "${node_path}" ]]; then
	printf 'REFUSED: node was not found on PATH.\n' >&2
	printf 'The way out:\n' >&2
	printf '  install_systemd_unit.sh --node /path/to/node\n' >&2
	exit 1
fi

if [[ ! -f "${entry_path}" ]]; then
	printf 'REFUSED: the build of rattorney is missing: %s\n' "${entry_path}" >&2
	printf 'The way out:\n' >&2
	printf '  cd %s && npm run build\n' "${tool_root}" >&2
	exit 1
fi

base_service_path="${HOME}/.local/bin:${HOME}/.opencode/bin:${HOME}/.npm-global/bin:/usr/local/bin:/usr/bin:/bin"
node_dir="$(dirname "${node_path}")"
case ":${base_service_path}:" in
*":${node_dir}:"*) service_path="${base_service_path}" ;;
*) service_path="${node_dir}:${base_service_path}" ;;
esac

if [[ "${remove_it}" == "yes" ]]; then
	remove_service_unit "${node_path}" rattorney "${unit_name}"
	exit 0
fi

unit_text="$(
	printf '[Unit]\n'
	printf 'Description=rattorney-ui - Read-only Task Overview web UI\n'
	printf 'After=network.target\n'
	printf '\n'
	printf '[Service]\n'
	printf 'Type=simple\n'
	printf 'Environment="PATH=%s"\n' "${service_path}"
	printf 'EnvironmentFile=-%s\n' "${DEFAULT_QUOTAPUS_REMOTE_ENV}"
	printf 'ExecStart=%s %s ui --host %s --port %s --no-open\n' \
		"${node_path}" "${entry_path}" "${host}" "${port}"
	printf 'Restart=always\n'
	printf 'RestartSec=%s\n' "${RESTART_DELAY_SECONDS}"
	printf '\n'
	printf '[Install]\n'
	printf 'WantedBy=default.target\n'
)"

if [[ "${print_it}" == "yes" ]]; then
	printf '%s\n' "${unit_text}"
	exit 0
fi

unit_dir="${HOME}/.config/systemd/user"
unit_file="${unit_dir}/${unit_name}.service"
mkdir -p "${unit_dir}"
printf '%s\n' "${unit_text}" >"${unit_file}"

if [[ "${host}" == *:* ]]; then
	ui_url="http://[${host}]:${port}"
else
	ui_url="http://${host}:${port}"
fi

cockpit_links_entry="${tool_root}/dist/src/ui/cockpit-links.js"
if [[ -f "${cockpit_links_entry}" ]]; then
	"${node_path}" --input-type=module -e \
		'import { pathToFileURL } from "node:url"; const mod = await import(pathToFileURL(process.argv[1]).href); mod.registerRattorneyUiUrl(process.argv[2]);' \
		"${cockpit_links_entry}" "${ui_url}"
fi

systemctl --user daemon-reload
record_unit_as_owner "${node_path}" rattorney "${unit_name}"

if [[ "${start_it}" == "yes" ]]; then
	systemctl --user enable --now "${unit_name}.service"
	systemctl --user is-active --quiet "${unit_name}.service"
else
	systemctl --user enable "${unit_name}.service"
fi
