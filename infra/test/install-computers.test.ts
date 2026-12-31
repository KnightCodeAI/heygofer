import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const infra = fileURLToPath(new URL("..", import.meta.url));

const STAND_INS = {
	docker: `case " $* " in
*" run "*) cat >/dev/null; echo public-key private-key ;;
*" ps -aq supervisor "*) [ ! -f "$FAKES/supervisor" ] || echo 0123456789ab ;;
*" up -d "*) echo up >>"$FAKES/calls"; touch "$FAKES/supervisor" ;;
esac`,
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

describe.skipIf(process.platform === "win32")("the installer's --docker-computers", () => {
	let dir: string;
	let fakes: string;
	const install = (...args: string[]) =>
		// oxlint-disable-next-line bots/windows-portable -- the installer is a sh script for Linux servers, skipped on Windows above
		execFileSync("sh", ["-s", "--", ...args], {
			cwd: dir,
			env: {
				...process.env,
				BOTS_DIR: join(dir, "heygofer"),
				BOTS_RAW_URL: pathToFileURL(infra).href.replace(/\/$/, ""),
				FAKES: fakes,
				PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
			},
			input: readFileSync(join(infra, "install.sh")),
		}).toString();
	const firstRun = (...args: string[]) =>
		install("--origin", "https://bots.example.com", "--owner", "me@example.com", ...args);
	const provider = () =>
		/^COMPUTER_PROVIDER=(.*)$/m.exec(readFileSync(join(dir, "heygofer", "compose", ".env"), "utf8"))?.[1];
	const set = (name: string) => writeFileSync(join(fakes, name), "");
	const calls = () => {
		const made = readFileSync(join(fakes, "calls"), "utf8");
		rmSync(join(fakes, "calls"));
		return made;
	};
	const unit = () => join(fakes, "heygofer-firewall.service");

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "heygofer computers-"));
		fakes = join(dir, "fakes");
		mkdirSync(fakes);
		mkdirSync(join(dir, "bin"));
		for (const [name, body] of Object.entries(STAND_INS))
			writeFileSync(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("turns Docker computers on for a server that was installed without them, as its last message says", () => {
		firstRun("--prepare-only");
		expect(provider()).toBe("e2b");
		install("--docker-computers", "--prepare-only");
		expect(provider()).toBe("docker");
		install("--prepare-only");
		expect(provider()).toBe("docker");
	}, 30_000);

	it("has systemd set the firewall whenever Docker starts, says so, and writes nothing the second time", () => {
		set("systemd");
		expect(firstRun("--docker-computers")).toContain("Wrote /etc/systemd/system/heygofer-firewall.service");
		expect(readFileSync(unit(), "utf8")).toContain(
			`ExecStart=/bin/sh "${join(dir, "heygofer", "computer-firewall.sh")}"`,
		);
		expect(calls()).toMatch(/^sudo sh .*computer-firewall\.sh\nup\n/);
		const again = install("--docker-computers");
		expect(again).not.toContain("Wrote");
		expect(again).not.toContain("A reboot removes");
		expect(calls()).not.toMatch(/sudo (install|systemctl)/);
	}, 30_000);

	it("sets it up on the first start after --prepare-only, and never brings back one the owner turned off", () => {
		set("systemd");
		firstRun("--docker-computers", "--prepare-only");
		expect(install()).toContain("Wrote");
		rmSync(join(fakes, "enabled"));
		rmSync(unit());
		expect(install()).toContain("A reboot removes the firewall");
		expect(existsSync(unit())).toBe(false);
	}, 30_000);

	it("says what to run after a reboot when the unit is left out, or without systemd", () => {
		const run = `sudo sh ${join(dir, "heygofer", "computer-firewall.sh")}`;
		const without = firstRun("--docker-computers");
		expect(without).toContain(run);
		expect(without).not.toContain("To have systemd do it");
		set("systemd");
		const leftOut = install("--docker-computers", "--no-firewall-unit");
		expect(leftOut).toContain(run);
		expect(leftOut).toContain("To have systemd do it");
		expect(existsSync(unit())).toBe(false);
	}, 30_000);

	it("starts nothing when the firewall cannot be set", () => {
		set("no-iptables");
		expect(() => firstRun("--docker-computers")).toThrow("nothing was started or stopped");
		expect(calls()).not.toContain("up");
	}, 30_000);
});
