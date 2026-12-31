import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const infra = fileURLToPath(new URL("..", import.meta.url));

const DOCKER = `#!/bin/sh
echo "$*" >>"$(dirname "$0")/calls"
case " $* " in *" run "*) cat >/dev/null ;; esac
echo public-key private-key
`;

describe.skipIf(process.platform === "win32")("the installer without a clone", () => {
	let dir: string;
	let settings: string;
	const run = (file: string, args: string[], input?: Buffer) => {
		const { BOTS_DIR: _elsewhere, ...inherited } = process.env;
		const env = {
			...inherited,
			PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
			BOTS_RAW_URL: pathToFileURL(infra).href.replace(/\/$/, ""),
		};
		return execFileSync(file, args, { cwd: dir, env, input }).toString();
	};
	const piped = (...args: string[]) => run("sh", ["-s", "--", ...args], readFileSync(join(infra, "install.sh")));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "heygofer-install-"));
		settings = join(dir, "heygofer", "compose", ".env");
		mkdirSync(join(dir, "bin"));
		writeFileSync(join(dir, "bin", "docker"), DOCKER, { mode: 0o755 });
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("leaves a script that runs by its own name, as the guide says to upgrade, and keeps the settings", () => {
		mkdirSync(join(dir, "heygofer", "compose"), { recursive: true });
		const kept = "BOTS_IMAGE=ghcr.io/knightcodeai/bots:edge\nAPP_ORIGIN=https://bots.example.com\n";
		writeFileSync(settings, kept);
		piped("--prepare-only");
		expect(run(join(dir, "heygofer", "install.sh"), ["--prepare-only"])).toContain(
			`then run ${join(dir, "heygofer")}/install.sh again to start.`,
		);
		expect(readFileSync(settings, "utf8")).toBe(kept);
	}, 30_000);

	it("starts the server also when the shell reads the script from the pipe line by line, as bash does", () => {
		const script = readFileSync(join(infra, "install.sh"));
		const args = ["-s", "--", "--origin", "https://bots.example.com", "--owner", "me@example.com"];
		expect(run("bash", args, script)).toContain("HeyGofer is starting on 127.0.0.1:8080.");
		expect(readFileSync(join(dir, "bin", "calls"), "utf8")).toMatch(/ up -d$/m);
	}, 30_000);

	it("keeps the secrets readable by their owner only when a later run adds to them", () => {
		piped("--origin", "https://bots.example.com", "--owner", "me@example.com", "--prepare-only");
		expect(statSync(settings).mode & 0o777).toBe(0o600);
		run("sh", [join(dir, "heygofer", "install.sh")]);
		expect(readFileSync(settings, "utf8")).toContain("\nVAPID_PRIVATE_KEY=private-key\n");
		expect(statSync(settings).mode & 0o777).toBe(0o600);
	}, 30_000);
});
