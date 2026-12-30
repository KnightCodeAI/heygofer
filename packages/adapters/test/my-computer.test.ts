import { generateKeyPairSync, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { myComputerTool } from "../src/bots/my-computer.ts";

const said = async (output: string) => {
	const tool = myComputerTool(async () => ({ ok: true, exitCode: 0, output }));
	const result = await tool.execute({ command: "cat log" }, {} as never, {} as never);
	return (result.output as { text: string }[])[0]!.text;
};

it("removes a key at the cut of a long command output, and does not read all of an endless one", async () => {
	const text = await said(`${"x".repeat(19_990)} sk-ant-abcdefghijklmnopqrstuvwx and more`);
	expect(text).toMatch(/x \[redacted\n\(Part of a long output is not shown\.\)$/);
	const start = performance.now();
	expect(await said("eyJ-".repeat(2_000_000))).toContain(`exit 0\n${"eyJ-".repeat(5_000)}\n(Part`);
	expect(performance.now() - start).toBeLessThan(2_000);
});

it("shows no part of a private key that the read ended in", async () => {
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
	});
	const lines = privateKey.trim().split("\n").slice(1, -1);
	const text = await said(privateKey.repeat(130));
	expect(lines.filter((line) => text.includes(line))).toEqual([]);
});

it("shows no part of the longest private key, wherever the read ends in it", async () => {
	const body = Array.from({ length: 252 }, () => randomBytes(48).toString("base64"));
	const key = `-----BEGIN PRIVATE KEY-----\n${body.join("\n")}\n-----END PRIVATE KEY-----\n`;
	for (const kept of [2_000, 9_000, key.length - 5]) {
		const plain = "plain line\n".repeat(1_650);
		const secret = `password=${"a".repeat(200_000 - kept - plain.length - 10)}\n`;
		const text = await said(`${secret}${plain}${key}${"more\n".repeat(5_000)}`);
		expect(text).toContain("password=[redacted]\n");
		expect(body.filter((line) => text.includes(line))).toEqual([]);
	}
});
