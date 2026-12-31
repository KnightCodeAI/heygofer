import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installerServer } from "./support/installer.ts";

describe.skipIf(process.platform === "win32")("the installer's --docker-computers", () => {
	let server: ReturnType<typeof installerServer>;

	beforeEach(() => {
		server = installerServer();
	});
	afterEach(() => server.remove());

	it("turns Docker computers on for a server that was installed without them, as its last message says", () => {
		server.firstRun("--prepare-only");
		expect(server.setting("COMPUTER_PROVIDER")).toBe("e2b");
		server.piped("--docker-computers", "--prepare-only");
		expect(server.setting("COMPUTER_PROVIDER")).toBe("docker");
		server.piped("--prepare-only");
		expect(server.setting("COMPUTER_PROVIDER")).toBe("docker");
	}, 30_000);

	it("has systemd set the firewall whenever Docker starts, says so, and writes nothing the second time", () => {
		server.set("systemd");
		expect(server.firstRun("--docker-computers")).toContain("Wrote /etc/systemd/system/heygofer-firewall.service");
		expect(readFileSync(server.unit, "utf8")).toContain(
			`ExecStart=/bin/sh "${join(server.home, "computer-firewall.sh")}"`,
		);
		expect(server.calls()).toMatch(/sudo sh .*computer-firewall\.sh\n[^]* up -d\n/);
		const again = server.piped("--docker-computers");
		expect(again).not.toContain("Wrote");
		expect(again).not.toContain("A reboot removes");
		expect(server.calls()).not.toMatch(/sudo (install|systemctl)/);
	}, 30_000);

	it("sets it up on the first start after --prepare-only, and never brings back one the owner removed", () => {
		server.set("systemd");
		server.firstRun("--docker-computers", "--prepare-only");
		expect(server.piped()).toContain("Wrote");
		server.unset("enabled");
		rmSync(server.unit);
		expect(server.piped()).toContain("A reboot removes the firewall");
		expect(existsSync(server.unit)).toBe(false);
	}, 30_000);

	it("says what to run after a reboot when the unit is left out, or without systemd", () => {
		const command = `sudo sh "${join(server.home, "computer-firewall.sh")}"`;
		const without = server.firstRun("--docker-computers");
		expect(without).toContain(command);
		expect(without).not.toContain("To have systemd do it");
		server.set("systemd");
		const leftOut = server.piped("--docker-computers", "--no-firewall-unit");
		expect(leftOut).toContain(command);
		expect(leftOut).toContain("To have systemd do it");
		expect(existsSync(server.unit)).toBe(false);
	}, 30_000);

	it("starts and stops nothing when the firewall cannot be set", () => {
		server.set("no-iptables");
		expect(() => server.firstRun("--docker-computers")).toThrow("nothing was started or stopped");
		expect(server.calls()).not.toMatch(/ (up -d|stop api worker)$/m);
	}, 30_000);
});
