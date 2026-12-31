import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const infra = fileURLToPath(new URL("..", import.meta.url));

describe.skipIf(process.platform === "win32")("the installer's --docker-computers", () => {
	let dir: string;
	let settings: string;
	const install = (...args: string[]) =>
		// oxlint-disable-next-line bots/windows-portable -- the installer is a sh script for Linux servers, skipped on Windows above
		execFileSync("sh", ["-s", "--", ...args], {
			cwd: dir,
			env: {
				...process.env,
				BOTS_DIR: join(dir, "heygofer"),
				BOTS_RAW_URL: pathToFileURL(infra).href.replace(/\/$/, ""),
				PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`,
			},
			input: readFileSync(join(infra, "install.sh")),
		}).toString();
	const provider = () => /^COMPUTER_PROVIDER=(.*)$/m.exec(readFileSync(settings, "utf8"))?.[1];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "heygofer-computers-"));
		settings = join(dir, "heygofer", "compose", ".env");
		mkdirSync(join(dir, "bin"));
		writeFileSync(join(dir, "bin", "docker"), "#!/bin/sh\n", { mode: 0o755 });
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("turns Docker computers on for a server that was installed without them, as its last message says", () => {
		install("--origin", "https://bots.example.com", "--owner", "me@example.com", "--prepare-only");
		expect(provider()).toBe("e2b");
		install("--docker-computers", "--prepare-only");
		expect(provider()).toBe("docker");
		install("--prepare-only");
		expect(provider()).toBe("docker");
	}, 30_000);
});
