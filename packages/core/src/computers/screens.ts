import { base64url, fromBase64url, hmac, hmacVerify, randomToken } from "../auth/util.ts";

export type ScreenMode = "view" | "control";

export interface ScreenGrant {
	accountId: string;
	botId: string;
	mode: ScreenMode;
	computer?: string;
	sessionId: string;
	expiresAt: number;
	nonce: string;
}

export const SCREEN_TTL_MS = 5 * 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function issueScreenToken(
	secret: string,
	grant: Omit<ScreenGrant, "expiresAt" | "nonce">,
	now = Date.now(),
): Promise<{ token: string; grant: ScreenGrant }> {
	const full: ScreenGrant = { ...grant, expiresAt: now + SCREEN_TTL_MS, nonce: randomToken(12) };
	const payload = base64url(encoder.encode(JSON.stringify(full)));
	return { token: `${payload}.${await hmac(secret, `screen:${payload}`)}`, grant: full };
}

export async function verifyScreenToken(
	secret: string,
	token: string,
	now = Date.now(),
): Promise<ScreenGrant | undefined> {
	const [payload, signature, extra] = token.split(".");
	if (!payload || !signature || extra !== undefined) return undefined;
	if (!(await hmacVerify(secret, `screen:${payload}`, signature))) return undefined;
	try {
		const grant = JSON.parse(decoder.decode(fromBase64url(payload))) as ScreenGrant;
		return grant.sessionId && grant.expiresAt > now ? grant : undefined;
	} catch {
		return undefined;
	}
}

export class ViewOnlyFilter {
	#buffer = new Uint8Array(0);
	#stage: "version" | "security" | "auth" | "init" | "messages" = "version";

	feed(bytes: Uint8Array, allowInput = false): Uint8Array | undefined {
		const joined = new Uint8Array(this.#buffer.length + bytes.length);
		joined.set(this.#buffer, 0);
		joined.set(bytes, this.#buffer.length);
		let offset = 0;
		const passed: Uint8Array[] = [];
		const take = (length: number): boolean => {
			if (joined.length - offset < length) return false;
			passed.push(joined.subarray(offset, offset + length));
			offset += length;
			return true;
		};
		for (;;) {
			if (this.#stage === "version") {
				if (!take(12)) break;
				this.#stage = "security";
			} else if (this.#stage === "security") {
				if (joined.length - offset < 1) break;
				const type = joined[offset];
				if (type !== 1 && type !== 2) return undefined;
				take(1);
				this.#stage = type === 2 ? "auth" : "init";
			} else if (this.#stage === "auth") {
				if (!take(16)) break;
				this.#stage = "init";
			} else if (this.#stage === "init") {
				if (!take(1)) break;
				this.#stage = "messages";
			} else {
				if (joined.length - offset < 1) break;
				const type = joined[offset];
				let length: number;
				if (type === 0) length = 20;
				else if (type === 3) length = 10;
				else if (type === 2) {
					if (joined.length - offset < 4) break;
					length = 4 + 4 * ((joined[offset + 2]! << 8) | joined[offset + 3]!);
				} else if (type === 4) length = 8;
				else if (type === 5) length = 6;
				else if (type === 6) {
					if (joined.length - offset < 8) break;
					length = 8 + Math.abs(new DataView(joined.buffer, joined.byteOffset + offset + 4, 4).getInt32(0));
				} else return undefined;
				if (type >= 4 && !allowInput) {
					if (joined.length - offset < length) break;
					offset += length;
					continue;
				}
				if (!take(length)) break;
				if (type === 2) passed[passed.length - 1] = pixelEncodings(passed[passed.length - 1]!);
			}
		}
		this.#buffer = joined.slice(offset);
		if (this.#buffer.length > 65_536) return undefined;
		const out = new Uint8Array(passed.reduce((total, part) => total + part.length, 0));
		let at = 0;
		for (const part of passed) {
			out.set(part, at);
			at += part.length;
		}
		return out;
	}
}

// noVNC negotiates ExtendedClipboard even with viewOnly=true. Do not offer exchanges our input policy forbids.
const NON_PIXEL_ENCODINGS = new Set([0xc0a1e5ce, 0xfffffec8, 0xfffffec7]);

function pixelEncodings(message: Uint8Array): Uint8Array {
	const filtered = new Uint8Array(message.length);
	filtered.set(message.subarray(0, 4));
	const source = new DataView(message.buffer, message.byteOffset, message.length);
	let length = 4;
	for (let offset = 4; offset < message.length; offset += 4) {
		if (NON_PIXEL_ENCODINGS.has(source.getUint32(offset))) continue;
		filtered.set(message.subarray(offset, offset + 4), length);
		length += 4;
	}
	new DataView(filtered.buffer).setUint16(2, (length - 4) / 4);
	return filtered.subarray(0, length);
}

type RecordedEvent =
	{ kind: "click"; x: number; y: number } | { kind: "type"; text: string } | { kind: "key"; keys: string[] };

const KEY_NAMES: Record<number, string> = { 0xff0d: "Enter", 0xff09: "Tab", 0xff1b: "Escape" };

export class InputRecorder {
	#buffer = new Uint8Array(0);
	#stage: "version" | "security" | "auth" | "init" | "messages" | "lost" = "version";
	#buttons = 0;
	#text = "";

	feed(bytes: Uint8Array): RecordedEvent[] {
		const events: RecordedEvent[] = [];
		if (this.#stage === "lost") return events;
		const joined = new Uint8Array(this.#buffer.length + bytes.length);
		joined.set(this.#buffer, 0);
		joined.set(bytes, this.#buffer.length);
		let offset = 0;
		const have = (length: number) => joined.length - offset >= length;
		for (;;) {
			if (this.#stage === "version") {
				if (!have(12)) break;
				offset += 12;
				this.#stage = "security";
			} else if (this.#stage === "security") {
				if (!have(1)) break;
				this.#stage = joined[offset] === 2 ? "auth" : "init";
				offset += 1;
			} else if (this.#stage === "auth") {
				if (!have(16)) break;
				offset += 16;
				this.#stage = "init";
			} else if (this.#stage === "init") {
				if (!have(1)) break;
				offset += 1;
				this.#stage = "messages";
			} else {
				if (!have(1)) break;
				const type = joined[offset]!;
				let length: number;
				if (type === 0) length = 20;
				else if (type === 3) length = 10;
				else if (type === 4) length = 8;
				else if (type === 5) length = 6;
				else if (type === 2 || type === 6) {
					if (!have(8)) break;
					// ClientCutText's length is signed: negative is the extended clipboard format, |length| bytes long. Read
					// unsigned, the caps message noVNC sends on connecting looked 4 GB long and stalled every recording.
					length =
						type === 2
							? 4 + 4 * ((joined[offset + 2]! << 8) | joined[offset + 3]!)
							: 8 + Math.abs(new DataView(joined.buffer, joined.byteOffset + offset + 4, 4).getInt32(0));
				} else {
					this.#stage = "lost";
					break;
				}
				if (!have(length)) break;
				const message = joined.subarray(offset, offset + length);
				offset += length;
				if (type === 5) {
					const buttons = message[1]!;
					if (this.#buttons === 0 && buttons !== 0)
						events.push(...this.flush(), {
							kind: "click",
							x: (message[2]! << 8) | message[3]!,
							y: (message[4]! << 8) | message[5]!,
						});
					this.#buttons = buttons;
				} else if (type === 4 && message[1] === 1) {
					const keysym = new DataView(message.buffer, message.byteOffset + 4, 4).getUint32(0);
					if (keysym >= 0x20 && keysym <= 0x7e) this.#text += String.fromCharCode(keysym);
					else if (keysym === 0xff08) this.#text = this.#text.slice(0, -1);
					else if (KEY_NAMES[keysym]) events.push(...this.flush(), { kind: "key", keys: [KEY_NAMES[keysym]!] });
				}
			}
		}
		this.#buffer = joined.slice(offset);
		if (this.#buffer.length > 65_536) this.#stage = "lost";
		return events;
	}

	get typing(): string {
		return this.#text;
	}

	flush(): RecordedEvent[] {
		if (!this.#text) return [];
		const text = this.#text;
		this.#text = "";
		return [{ kind: "type", text }];
	}
}
