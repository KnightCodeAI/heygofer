import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const infra = fileURLToPath(new URL("../..", import.meta.url));

export const SCRIPT = readFileSync(join(infra, "install.sh"));

const STAND_INS = {
	docker: `echo "docker $*" >>"$FAKES/calls"
[ "$1" != compose ] || [ "$2" = version ] || { [ -f "$3" ] && [ -f "$5" ]; } || exit 14
case " $* " in
*" run "*) cat >/dev/null; echo public-key private-key ;;
*" ps -aq supervisor "*) [ ! -f "$FAKES/supervisor" ] || echo 0123456789ab ;;
*" up -d "*) touch "$FAKES/supervisor" ;;
esac`,
	curl: `case " $* " in *" $FAKES_BREAK_AT "* | *" http"*) exit 7 ;; esac
while [ $# -gt 0 ]; do case "$1" in -o) to=$2; shift 2 ;; file://*) from=$1; shift ;; *) shift ;; esac; done
cat "$FAKES_INFRA/\${from#"$BOTS_RAW_URL/"}" >"$to"`,
	id: "echo 1000",
	sudo: `for word; do
	shift
	case "$word" in /etc/systemd/system/*) word="$FAKES/\${word##*/}" ;; esac
	set -- "$@" "$word"
done
echo "sudo $1 $2" >>"$FAKES/calls"
exec "$@"`,
	iptables: '[ ! -f "$FAKES/no-iptables" ] || exit 3',
	"iptables-restore": 'cat >"$FAKES/rules"',
	systemctl: `[ -f "$FAKES/systemd" ] || exit 1
case "$1" in
is-enabled) [ -f "$FAKES/enabled" ] ;;
enable) touch "$FAKES/enabled" ;;
esac`,
};

export function installerServer() {
	const dir = mkdtempSync(join(tmpdir(), "heygofer install-"));
	const fakes = join(dir, "fakes");
	mkdirSync(fakes);
	mkdirSync(join(dir, "bin"));
	const standIn = (name: string, body: string) =>
		writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	for (const [name, body] of Object.entries(STAND_INS)) standIn(name, body);
	const url = pathToFileURL(infra).href.replace(/\/$/, "");
	const run = (
		file: string,
		args: string[],
		input: Buffer = Buffer.alloc(0),
		extra: Record<string, string> = {},
		cwd = dir,
	) => {
		const { BOTS_DIR: _elsewhere, ...inherited } = process.env;
		const PATH = `${join(dir, "bin")}${delimiter}${process.env.PATH}`;
		const env = {
			...inherited,
			FAKES: fakes,
			FAKES_INFRA: infra,
			FAKES_BREAK_AT: "-",
			BOTS_RAW_URL: url,
			PATH,
			...extra,
		};
		return execFileSync(file, args, { cwd, env, input, stdio: "pipe" }).toString();
	};
	const piped = (...args: string[]) => run("sh", ["-s", "--", ...args], SCRIPT);
	const home = join(dir, "heygofer");
	const settings = join(home, "compose", ".env");
	const callsFile = join(fakes, "calls");
	return {
		home,
		settings,
		url,
		run,
		piped,
		standIn,
		firstRun: (...args: string[]) =>
			piped("--origin", "https://bots.example.com", "--owner", "me@example.com", ...args),
		setting: (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(settings, "utf8"))?.[1],
		set: (name: string) => writeFileSync(join(fakes, name), ""),
		unset: (name: string) => rmSync(join(fakes, name)),
		unit: join(fakes, "heygofer-firewall.service"),
		calls: () => {
			const made = existsSync(callsFile) ? readFileSync(callsFile, "utf8") : "";
			rmSync(callsFile, { force: true });
			return made;
		},
		remove: () => rmSync(dir, { recursive: true, force: true }),
	};
}
