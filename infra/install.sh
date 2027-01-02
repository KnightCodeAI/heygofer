#!/bin/sh
# Installs or upgrades HeyGofer with Docker Compose, from the published images.
#
#   curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh -s -- \
#     --origin https://bots.example.com --owner you@example.com
#
# Without a clone it keeps its files in ./heygofer (or $BOTS_DIR), fetched from the release its image runs
# (the newest release for `latest`, the pinned one for a `v*` tag, main for anything else) or from BOTS_RAW_URL; run its
# install.sh again to upgrade.
# Options: --origin, --owner (first run only), --docker-computers (also writes a systemd unit that sets the computers'
# firewall after a reboot; --no-firewall-unit leaves it out), --prepare-only (write the .env and stop, to edit it before
# the first start), --build (build the images from this clone).
#
# Everything is in functions, and main is called on the last line, so a download that breaks off runs nothing.
set -eu

repository=KnightCodeAI/heygofer
unit=heygofer-firewall.service
unit_file=/etc/systemd/system/$unit

usage() {
	echo "usage: install.sh [--origin https://...] [--owner you@example.com] [--docker-computers]"
	echo "                  [--no-firewall-unit] [--prepare-only] [--build]"
	echo "Run with no options to upgrade. infra/README.md explains each step."
	exit "${1:-0}"
}

value_of() {
	sed -n "s/^$1=//p" "$env_file" 2>/dev/null | tail -n 1 |
		sed "s/[[:space:]]*\$//; s/^\"\(.*\)\"\$/\1/; s/^'\(.*\)'\$/\1/"
}

hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
base64_bytes() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

# On a full disk some awks write part of the file and report no error, so the copy is checked before it replaces the
# settings: every line is there, and the new one.
set_key() (
	[ -n "$2" ] || { echo "Could not make a value for $1" >&2; exit 1; }
	umask 077
	rm -f "$env_file.tmp"
	awk -v key="$1" -v value="$2" 'BEGIN { done = 0 }
		index($0, key "=") == 1 { print key "=" value; done = 1; next }
		{ print }
		END { if (!done) print key "=" value }' "$env_file" >"$env_file.tmp" &&
		[ "$(wc -l <"$env_file.tmp")" -ge "$(awk 'END { print NR }' "$env_file")" ] &&
		grep -qxF -- "$1=$2" "$env_file.tmp" &&
		mv "$env_file.tmp" "$env_file" || {
		rm -f "$env_file.tmp"
		echo "Could not write $1 to $env_file, which is as it was. Is the disk full?" >&2
		exit 1
	}
)

compose() {
	docker compose -f "$compose_dir/docker-compose.yml" --env-file "$env_file" ${computers_profile:+--profile docker-computers} "$@"
}
in_image() { compose run --rm --no-deps -T api "$@" </dev/null; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }

fetch_files() {
	command -v curl >/dev/null || { echo "curl is not installed" >&2; exit 1; }
	mkdir -p "$here/compose"
	pinned=$(value_of BOTS_IMAGE)
	tag=${pinned##*/}
	case "$tag" in *:*) tag=${tag##*:} ;; *) tag=latest ;; esac
	if [ -n "${BOTS_RAW_URL:-}" ]; then
		ref=$BOTS_RAW_URL
	else
		case "$tag" in
		latest)
			ref=$(curl -fsSL --connect-timeout 20 --max-time 60 "https://api.github.com/repos/$repository/releases/latest" 2>/dev/null |
				sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)
			[ -n "$ref" ] || { ref=main; echo "No release is published yet; using the files on main."; }
			;;
		v[0-9]*) ref=$tag ;;
		*) ref=main ;;
		esac
	fi
	raw=${BOTS_RAW_URL:-https://raw.githubusercontent.com/$repository/$ref/infra}
	files="install.sh computer-firewall.sh compose/docker-compose.yml compose/.env.example"
	for file in $files; do
		curl -fsSL --connect-timeout 20 --max-time 300 --retry 3 "$raw/$file" -o "$here/$file.tmp" || { echo "Could not download $raw/$file" >&2; exit 1; }
	done
	chmod +x "$here/install.sh.tmp" "$here/computer-firewall.sh.tmp"
	for file in $files; do mv "$here/$file.tmp" "$here/$file"; done
	echo "Fetched the compose files of $ref into $here."
}

# Written under another name and moved when complete, so a run that breaks off leaves no settings without secrets.
write_settings() (
	umask 077
	settings=$env_file
	env_file=$settings.new
	rm -f "$env_file"
	cp "$compose_dir/.env.example" "$env_file"
	set_key APP_ORIGIN "$origin"
	set_key SIGNUPS closed
	set_key OWNER_EMAIL "$owner"
	set_key BOTS_DB_OWNER_PASSWORD "$(hex 24)"
	set_key BOTS_DB_RUNTIME_PASSWORD "$(hex 24)"
	set_key SESSION_SECRET "$(hex 32)"
	set_key ENCRYPTION_KEY "$(base64_bytes 32)"
	set_key S3_SECRET_ACCESS_KEY "$(hex 24)"
	set_key COMPUTER_SUPERVISOR_TOKEN "$(hex 24)"
	set_key INBOUND_MAIL_SECRET "$(hex 32)"
	mv "$env_file" "$settings"
)

name_unused_settings() {
	unused=$(awk 'NR == FNR {
			while (match($0, /\$\{[A-Z0-9_]+/)) { seen[substr($0, RSTART + 2, RLENGTH - 2)] = 1; $0 = substr($0, RSTART + RLENGTH) }
			next
		}
		/^[A-Z0-9_]+=./ { key = substr($0, 1, index($0, "=") - 1); if (!(key in seen)) print key }' \
		"$compose_dir/docker-compose.yml" "$env_file" | tr '\n' ' ')
	[ -n "$unused" ] || return 0
	echo "These settings in $env_file reach no service, so they do nothing: $unused" >&2
	echo "Check their spelling against $compose_dir/.env.example." >&2
}

set_firewall() {
	as_root sh "$firewall" || {
		echo "The firewall for the bots' computers could not be set, so nothing was started or stopped. Without it their" >&2
		echo "computers reach this server, your network and mail ports. Solve the error above and run this again, or set" >&2
		echo "COMPUTER_PROVIDER=e2b in $env_file to run without computers on this server." >&2
		exit 1
	}
}

write_unit() {
	wanted=$(mktemp)
	quoted=$(printf %s "$firewall" | sed 's/[\\"]/\\&/g; s/%/%%/g; s/\$/$$/g')
	cat >"$wanted" <<EOF
[Unit]
Description=The firewall for the computers of HeyGofer's bots
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh "$quoted"

[Install]
WantedBy=docker.service
EOF
	written=true
	if as_root cmp -s "$wanted" "$unit_file" 2>/dev/null; then
		systemctl is-enabled --quiet "$unit" || as_root systemctl enable --now "$unit" || written=false
	elif as_root install -m 644 "$wanted" "$unit_file" && as_root systemctl daemon-reload && as_root systemctl enable --now "$unit"; then
		echo "Wrote $unit_file: whenever Docker starts, also after a reboot, systemd runs"
		echo "$firewall, which keeps bots' computers away from this server and your network."
		echo "infra/README.md, \"Computers\", says how to remove it."
	else
		written=false
	fi
	rm -f "$wanted"
	[ "$written" = true ]
}

# An enabled unit is kept up to date. A new one is written only when Docker computers are asked for or start here for the
# first time, so an upgrade never brings back one that the owner removed.
keep_firewall() {
	with_systemd=""
	if command -v systemctl >/dev/null && systemctl cat docker.service >/dev/null 2>&1; then
		with_systemd=" To have systemd do it, run: sh \"$here/install.sh\" --docker-computers"
		if systemctl is-enabled --quiet "$unit" 2>/dev/null || { [ "$new_computers" = true ] && [ "$firewall_unit" = true ]; }; then
			! write_unit || return 0
		fi
	fi
	echo "A reboot removes the firewall of the bots' computers, and nothing on this server puts it back. After each"
	echo "reboot run: sudo sh \"$firewall\".$with_systemd"
}

main() {
	origin=""
	owner=""
	docker_computers=false
	firewall_unit=true
	prepare_only=false
	build=false
	while [ $# -gt 0 ]; do
		case "$1" in
		--origin) origin=${2:?--origin needs a value}; shift 2 ;;
		--owner) owner=${2:?--owner needs a value}; shift 2 ;;
		--docker-computers) docker_computers=true; shift ;;
		--no-firewall-unit) firewall_unit=false; shift ;;
		--prepare-only) prepare_only=true; shift ;;
		--build) build=true; shift ;;
		-h | --help) usage ;;
		*) echo "unknown option: $1" >&2; usage 1 ;;
		esac
	done

	# From a pipe, $0 is the shell (sh, /bin/bash): then the files are in BOTS_DIR or here.
	case "${0##*/}" in
	*.sh) script_dir=$(cd "$(dirname "$0")" && pwd) ;;
	*) script_dir=${BOTS_DIR:-$PWD} ;;
	esac
	if [ -f "$script_dir/Dockerfile" ] && [ -f "$script_dir/compose/docker-compose.yml" ]; then
		here=$script_dir
		repo=$(cd "$here/.." && pwd)
	else
		[ "$build" = false ] || { echo "--build needs a clone of the repository" >&2; exit 1; }
		repo=""
		if [ -f "$script_dir/compose/docker-compose.yml" ]; then here=$script_dir; else here=${BOTS_DIR:-$PWD/heygofer}; fi
		mkdir -p "$here"
		here=$(cd "$here" && pwd)
	fi
	compose_dir="$here/compose"
	env_file="$compose_dir/.env"
	firewall="$here/computer-firewall.sh"
	[ -n "$repo" ] || fetch_files

	command -v docker >/dev/null || { echo "Docker is not installed: https://docs.docker.com/engine/install/" >&2; exit 1; }
	docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is not installed" >&2; exit 1; }

	if [ -f "$env_file" ]; then
		echo "Keeping $env_file (delete it to start over; the database and files keep the old secrets)."
	else
		[ -n "$origin" ] || { echo "--origin is required on the first run (the address people open, https://...)" >&2; exit 1; }
		[ -n "$owner" ] || { echo "--owner is required on the first run (the email address that signs in)" >&2; exit 1; }
		write_settings
		echo "Wrote $env_file. Copy ENCRYPTION_KEY somewhere safe: without it no file or secret can be read again."
	fi
	[ "$docker_computers" = false ] || set_key COMPUTER_PROVIDER docker
	if [ "$prepare_only" = true ]; then
		echo "Edit $env_file (compose/.env.example explains each setting), then run it again to start: \"$here/install.sh\""
		exit 0
	fi
	name_unused_settings

	new_computers=$docker_computers
	[ "$(value_of COMPUTER_PROVIDER)" != docker ] || docker_computers=true
	computers_profile=""
	[ "$docker_computers" = false ] || computers_profile=on
	computer_image=$(value_of BOTS_COMPUTER_IMAGE)
	computer_image=${computer_image:-ghcr.io/knightcodeai/bots-computer:latest}

	if [ "$build" = false ] && ! compose pull migrate; then
		[ -n "$repo" ] || { echo "Could not pull the server image. Check the network, or BOTS_IMAGE in $env_file." >&2; exit 1; }
		echo "Could not pull the server image; building it from this clone instead."
		build=true
	fi
	if [ "$build" = true ]; then
		(cd "$repo" && compose build migrate)
		[ "$docker_computers" = false ] || (cd "$repo" && docker build -f apps/computer/Dockerfile -t "$computer_image" .)
	elif [ "$docker_computers" = true ]; then
		docker pull "$computer_image"
	fi
	if [ -z "$(value_of VAPID_PUBLIC_KEY)" ] || [ -z "$(value_of VAPID_PRIVATE_KEY)" ]; then
		keys=$(in_image node -e "const c=require('crypto'),j=c.generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'jwk'}),b=(x)=>Buffer.from(x,'base64url');console.log(Buffer.concat([Buffer.from([4]),b(j.x),b(j.y)]).toString('base64url'),j.d)")
		set_key VAPID_PUBLIC_KEY "${keys%% *}"
		set_key VAPID_PRIVATE_KEY "${keys##* }"
		echo "Made a Web Push key pair (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY): browsers and the desktop app get notifications."
	fi

	if [ "$docker_computers" = true ]; then
		[ -n "$(compose ps -aq supervisor)" ] || new_computers=true
		set_firewall
	fi
	compose stop api worker
	compose up -d
	[ "$docker_computers" = false ] || keep_firewall

	port=$(value_of BOTS_API_PORT)
	echo "HeyGofer is starting on 127.0.0.1:${port:-8080}. Put a TLS proxy in front of it for $(value_of APP_ORIGIN)"
	echo "(the README in KnightCodeAI/heygofer/infra has a Caddy example). To upgrade, run: \"$here/install.sh\""
	if [ "$docker_computers" = false ] && [ -n "$(value_of E2B_API_KEY)" ] && [ -z "$(value_of E2B_TEMPLATE)" ]; then
		echo "The worker builds this version's E2B template in your E2B team when it first starts (a few minutes; until"
		echo "then bots have no computers). Follow it with: docker compose -f \"$compose_dir/docker-compose.yml\" logs -f worker"
	elif [ "$docker_computers" = false ] && [ -z "$(value_of E2B_API_KEY)" ]; then
		echo "Bots have no computers yet: set E2B_API_KEY in $env_file and run \"$here/install.sh\" again, or run it with"
		echo "--docker-computers to run them on this server."
	fi
	if [ -z "$(value_of CLOUDFLARE_EMAIL_API_TOKEN)" ]; then
		echo "No mail service is set up, so sign-in codes go to the API's log. Open the site, enter $(value_of OWNER_EMAIL),"
		echo "then read the code with: docker compose -f \"$compose_dir/docker-compose.yml\" logs api | grep \"sign-in code\""
	fi
}

main "$@"
