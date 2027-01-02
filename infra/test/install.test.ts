import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installerServer, SCRIPT } from "./support/installer.ts";

const ORIGIN = ["--origin", "https://bots.example.com", "--owner", "me@example.com"];
const STARTED = "HeyGofer is starting on 127.0.0.1:8080.";

describe.skipIf(process.platform === "win32")("the installer without a clone", () => {
	let server: ReturnType<typeof installerServer>;
	const keep = (text: string) => {
		mkdirSync(dirname(server.settings), { recursive: true });
		writeFileSync(server.settings, text);
	};

	beforeEach(() => {
		server = installerServer();
	});
	afterEach(() => server.remove());

	it("leaves a script that runs by its own name, as the guide says to upgrade, and keeps the settings", () => {
		const kept = "BOTS_IMAGE=ghcr.io/knightcodeai/bots:edge\nAPP_ORIGIN=https://bots.example.com\n";
		keep(kept);
		server.piped("--prepare-only");
		expect(server.run(join(server.home, "install.sh"), ["--prepare-only"])).toContain(
			`then run it again to start: "${server.home}/install.sh"`,
		);
		expect(readFileSync(server.settings, "utf8")).toBe(kept);
	}, 30_000);

	it.each(["sh", "bash", "/bin/sh"])(
		"starts the server when %s reads the script from the pipe",
		(shell) => {
			expect(server.run(shell, ["-s", "--", ...ORIGIN], SCRIPT)).toContain(STARTED);
			expect(server.calls()).toMatch(/ up -d$/m);
			expect(existsSync(join(server.home, "heygofer"))).toBe(false);
		},
		30_000,
	);

	it.each(["sh", "bash", "/bin/sh"])(
		"upgrades the server it stands in when %s reads the script inside its folder",
		(shell) => {
			server.firstRun("--prepare-only");
			server.run(shell, ["-s", "--", "--prepare-only"], SCRIPT, {}, server.home);
			expect(existsSync(join(server.home, "heygofer"))).toBe(false);
		},
		30_000,
	);

	it("runs nothing when the download of the script breaks off", () => {
		server.firstRun();
		server.calls();
		const lines = SCRIPT.toString().split(/(?<=\n)/);
		for (const last of ["compose stop api worker\n", "set -eu\n", "}\n"]) {
			const part = lines.slice(0, lines.findLastIndex((line) => line.endsWith(last)) + 1).join("");
			expect(part.length).toBeGreaterThan(0);
			try {
				server.run("sh", ["-s"], Buffer.from(part));
			} catch {}
			expect(server.calls()).toBe("");
		}
	}, 30_000);

	it("keeps the secrets readable by their owner only, also after a run that broke off", () => {
		server.firstRun("--prepare-only");
		expect(statSync(server.settings).mode & 0o777).toBe(0o600);
		writeFileSync(`${server.settings}.tmp`, "", { mode: 0o644 });
		server.run("sh", [join(server.home, "install.sh")]);
		expect(server.setting("VAPID_PRIVATE_KEY")).toBe("private-key");
		expect(statSync(server.settings).mode & 0o777).toBe(0o600);
	}, 30_000);

	it("keeps every setting when the disk is full and awk does not say so", () => {
		server.firstRun("--prepare-only");
		const before = readFileSync(server.settings, "utf8");
		server.standIn(
			"awk",
			'case "$*" in *key=VAPID*) head -c 200 "$FAKES_INFRA/compose/.env.example" ;; *) exec /usr/bin/awk "$@" ;; esac',
		);
		expect(() => server.piped()).toThrow("Is the disk full?");
		expect(readFileSync(server.settings, "utf8")).toBe(before);
		expect(server.calls()).not.toContain("up -d");
	}, 30_000);

	it("changes no file when one of them cannot be downloaded, and leaves no settings when they are half written", () => {
		server.firstRun("--prepare-only");
		writeFileSync(join(server.home, "install.sh"), "old", { mode: 0o755 });
		const from = `${server.url}/compose/docker-compose.yml`;
		expect(() => server.run("sh", ["-s"], SCRIPT, { FAKES_BREAK_AT: from })).toThrow(`Could not download ${from}`);
		expect(readFileSync(join(server.home, "install.sh"), "utf8")).toBe("old");
		const other = installerServer();
		try {
			other.standIn("base64", "exit 1");
			other.standIn("tr", "exit 1");
			expect(() => other.firstRun("--prepare-only")).toThrow();
			expect(existsSync(other.settings)).toBe(false);
		} finally {
			other.remove();
		}
	}, 30_000);

	it("reads settings in quotes and with Windows line endings as Compose does", () => {
		keep('COMPUTER_PROVIDER="docker"\r\nBOTS_COMPUTER_IMAGE=\'example/computer:1\'\r\nVAPID_PUBLIC_KEY=""\r\n');
		expect(server.piped()).toContain(STARTED);
		const calls = server.calls();
		expect(calls).toContain("docker pull example/computer:1\n");
		expect(calls).toContain("--profile docker-computers up -d");
		expect(server.setting("VAPID_PUBLIC_KEY")).toBe("public-key");
	}, 30_000);
});
