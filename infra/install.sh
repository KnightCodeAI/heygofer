#!/bin/sh
# Installs or upgrades HeyGofer with Docker Compose, from the published images.
#
#   curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh -s -- \
#     --origin https://bots.example.com --owner you@example.com
#
# Without a clone it keeps its files in ./heygofer (or $BOTS_DIR), fetched from the release its image runs
# (the newest release for `latest`, the pinned one for a `v*` tag, main for anything else) or from BOTS_RAW_URL; run its
# install.sh again to upgrade.
# Options: --origin, --owner (first run only), --docker-computers, --prepare-only (write the .env and stop, to edit it
# before the first start), --build (build the images from this clone).
set -eu

repository=KnightCodeAI/heygofer
script_dir=$(cd "$(dirname "$0")" 2>/dev/null && pwd) || script_dir=""
origin=""
owner=""
docker_computers=false
prepare_only=false
build=false

usage() {
	echo "usage: install.sh [--origin https://...] [--owner you@example.com] [--docker-computers] [--prepare-only] [--build]"
	echo "Run with no options to upgrade. infra/README.md explains each step."
	exit "${1:-0}"
}

while [ $# -gt 0 ]; do
	case "$1" in
	--origin) origin=${2:?--origin needs a value}; shift 2 ;;
	--owner) owner=${2:?--owner needs a value}; shift 2 ;;
	--docker-computers) docker_computers=true; shift ;;
	--prepare-only) prepare_only=true; shift ;;
	--build) build=true; shift ;;
	-h | --help) usage ;;
	*) echo "unknown option: $1" >&2; usage 1 ;;
	esac
done

if [ -n "$script_dir" ] && [ -f "$script_dir/Dockerfile" ]; then
	here=$script_dir
	repo=$(cd "$here/.." && pwd)
else
	[ "$build" = false ] || { echo "--build needs a clone of the repository" >&2; exit 1; }
	command -v curl >/dev/null || { echo "curl is not installed" >&2; exit 1; }
	if [ -n "$script_dir" ] && [ -f "$script_dir/compose/docker-compose.yml" ]; then here=$script_dir; else here=${BOTS_DIR:-$PWD/heygofer}; fi
	repo=""
	mkdir -p "$here/compose"
	pinned=$(sed -n 's/^BOTS_IMAGE=//p' "$here/compose/.env" 2>/dev/null | tail -n 1)
	tag=${pinned##*/}
	case "$tag" in *:*) tag=${tag##*:} ;; *) tag=latest ;; esac
	case "$tag" in
	latest)
		ref=$(curl -fsSL --connect-timeout 20 --max-time 60 "https://api.github.com/repos/$repository/releases/latest" 2>/dev/null |
			sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p' | head -n 1)
		[ -n "$ref" ] || { ref=main; echo "No release is published yet; using the files on main."; }
		;;
	v[0-9]*) ref=$tag ;;
	*) ref=main ;;
	esac
	raw=${BOTS_RAW_URL:-https://raw.githubusercontent.com/$repository/$ref/infra}
	for file in install.sh computer-firewall.sh compose/docker-compose.yml compose/.env.example; do
		curl -fsSL --connect-timeout 20 --max-time 300 --retry 3 "$raw/$file" -o "$here/$file.tmp" || { echo "Could not download $raw/$file" >&2; exit 1; }
		mv "$here/$file.tmp" "$here/$file"
	done
	chmod +x "$here/install.sh" "$here/computer-firewall.sh"
	echo "Fetched the compose files of $ref into $here."
fi
compose_dir="$here/compose"
env_file="$compose_dir/.env"

command -v docker >/dev/null || { echo "Docker is not installed: https://docs.docker.com/engine/install/" >&2; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is not installed" >&2; exit 1; }

hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
base64_bytes() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

set_key() (
	umask 077
	awk -v key="$1" -v value="$2" 'BEGIN { done = 0 }
		index($0, key "=") == 1 { print key "=" value; done = 1; next }
		{ print }
		END { if (!done) print key "=" value }' "$env_file" >"$env_file.tmp"
	mv "$env_file.tmp" "$env_file"
)

if [ -f "$env_file" ]; then
	echo "Keeping $env_file (delete it to start over; the database and files keep the old secrets)."
else
	[ -n "$origin" ] || { echo "--origin is required on the first run (the address people open, https://...)" >&2; exit 1; }
	[ -n "$owner" ] || { echo "--owner is required on the first run (the email address that signs in)" >&2; exit 1; }
	umask 077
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
	if [ "$docker_computers" = true ]; then set_key COMPUTER_PROVIDER docker; fi
	echo "Wrote $env_file. Copy ENCRYPTION_KEY somewhere safe: without it no file or secret can be read again."
fi
if [ "$prepare_only" = true ]; then
	echo "Edit $env_file (compose/.env.example explains each setting), then run $here/install.sh again to start."
	exit 0
fi

unused=$(awk 'NR == FNR {
		while (match($0, /\$\{[A-Z0-9_]+/)) { seen[substr($0, RSTART + 2, RLENGTH - 2)] = 1; $0 = substr($0, RSTART + RLENGTH) }
		next
	}
	/^[A-Z0-9_]+=./ { key = substr($0, 1, index($0, "=") - 1); if (!(key in seen)) print key }' \
	"$compose_dir/docker-compose.yml" "$env_file" | tr '\n' ' ')
if [ -n "$unused" ]; then
	echo "These settings in $env_file reach no service, so they do nothing: $unused" >&2
	echo "Check their spelling against $compose_dir/.env.example." >&2
fi

value_of() { sed -n "s/^$1=//p" "$env_file" | tail -n 1; }
[ "$(value_of COMPUTER_PROVIDER)" != docker ] || docker_computers=true
compose="docker compose -f $compose_dir/docker-compose.yml --env-file $env_file"
[ "$docker_computers" = false ] || compose="$compose --profile docker-computers"
computer_image=$(value_of BOTS_COMPUTER_IMAGE)
computer_image=${computer_image:-ghcr.io/knightcodeai/bots-computer:latest}

if [ "$build" = false ] && ! $compose pull migrate; then
	[ -n "$repo" ] || { echo "Could not pull the server image. Check the network, or BOTS_IMAGE in $env_file." >&2; exit 1; }
	echo "Could not pull the server image; building it from this clone instead."
	build=true
fi
if [ "$build" = true ]; then
	(cd "$repo" && $compose build migrate)
	[ "$docker_computers" = false ] || (cd "$repo" && docker build -f apps/computer/Dockerfile -t "$computer_image" .)
elif [ "$docker_computers" = true ]; then
	docker pull "$computer_image"
fi
in_image() { $compose run --rm --no-deps -T api "$@" </dev/null; }
if [ -z "$(value_of VAPID_PUBLIC_KEY)" ] || [ -z "$(value_of VAPID_PRIVATE_KEY)" ]; then
	keys=$(in_image node -e "const c=require('crypto'),j=c.generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'jwk'}),b=(x)=>Buffer.from(x,'base64url');console.log(Buffer.concat([Buffer.from([4]),b(j.x),b(j.y)]).toString('base64url'),j.d)")
	set_key VAPID_PUBLIC_KEY "${keys%% *}"
	set_key VAPID_PRIVATE_KEY "${keys##* }"
	echo "Made a Web Push key pair (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY): browsers and the desktop app get notifications."
fi
$compose stop api worker
$compose up -d
if [ "$docker_computers" = true ]; then
	if [ "$(id -u)" = 0 ]; then
		sh "$here/computer-firewall.sh"
	else
		sudo sh "$here/computer-firewall.sh"
	fi
fi

port=$(value_of BOTS_API_PORT)
echo "HeyGofer is starting on 127.0.0.1:${port:-8080}. Put a TLS proxy in front of it for $(value_of APP_ORIGIN)"
echo "(the README in KnightCodeAI/heygofer/infra has a Caddy example). Run $here/install.sh again to upgrade."
if [ "$docker_computers" = false ] && [ -n "$(value_of E2B_API_KEY)" ] && [ -z "$(value_of E2B_TEMPLATE)" ]; then
	echo "The worker builds this version's E2B template in your E2B team when it first starts (a few minutes; until"
	echo "then bots have no computers). Follow it with: docker compose -f $compose_dir/docker-compose.yml logs -f worker"
elif [ "$docker_computers" = false ] && [ -z "$(value_of E2B_API_KEY)" ]; then
	echo "Bots have no computers yet: set E2B_API_KEY in $env_file and run $here/install.sh again, or run it with"
	echo "--docker-computers to run them on this server."
fi
if [ -z "$(value_of CLOUDFLARE_EMAIL_API_TOKEN)" ]; then
	echo "No mail service is set up, so sign-in codes go to the API's log. Open the site, enter $(value_of OWNER_EMAIL),"
	echo "then read the code with: docker compose -f $compose_dir/docker-compose.yml logs api | grep \"sign-in code\""
fi
