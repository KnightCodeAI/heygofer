import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeWhole } from "./whole-file.ts";

export const HOSTED_ORIGIN = "https://bots.knightcode.dev";

const FILE = "server";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function serverAddress(text: string): string | { problem: string } {
	const trimmed = text.trim();
	if (!trimmed) return { problem: "Enter the address you open HeyGofer at, such as https://bots.example.com." };
	let url: URL;
	try {
		url = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
	} catch {
		return { problem: "That is not a web address." };
	}
	if (url.protocol === "https:") return url.origin;
	if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return url.origin;
	return { problem: "Use an https:// address; plain http:// works only for this computer (localhost)." };
}

export function serverOrigin(env: Readonly<Record<string, string | undefined>>, dir: string): string {
	const pinned = env.HEYGOFER_ORIGIN?.trim();
	if (pinned) return pinned;
	const path = join(dir, FILE);
	if (!existsSync(path)) return HOSTED_ORIGIN;
	const saved = serverAddress(readFileSync(path, "utf8"));
	return typeof saved === "string" ? saved : HOSTED_ORIGIN;
}

export function saveServer(dir: string, origin: string): void {
	mkdirSync(dir, { recursive: true });
	if (origin === HOSTED_ORIGIN) rmSync(join(dir, FILE), { force: true });
	else writeWhole(join(dir, FILE), origin);
}
