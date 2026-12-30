// Web Push: VAPID-signed (RFC 8292) and encrypted with aes128gcm (RFC 8291), all with Web Crypto. The push service sees
// only the encrypted payload; a subscription the service reports gone (404, 410) is dropped.
import { base64url, fromBase64url } from "../auth/util.ts";

export interface PushSubscription {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

export interface PushPayload {
	title: string;
	body: string;
	path: string;
	tag: string;
}

export type PushResult =
	| { outcome: "sent" }
	| { outcome: "gone" }
	| { outcome: "later" | "refused"; status: number; waitMs?: number; error?: unknown };

const SEND_TIMEOUT_MS = 15_000;
const NEWS_KEPT_S = 4 * 60 * 60;
const WAITING_KEPT_S = 24 * 60 * 60;

const encoder = new TextEncoder();

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
};

async function hkdf(
	salt: Uint8Array<ArrayBuffer>,
	ikm: Uint8Array<ArrayBuffer>,
	info: Uint8Array<ArrayBuffer>,
	bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

export async function encryptPayload(
	subscription: PushSubscription,
	plaintext: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	const uaPublic = fromBase64url(subscription.keys.p256dh);
	const authSecret = fromBase64url(subscription.keys.auth);
	const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer);
	const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const ecdh: EcdhKeyDeriveParams = { name: "ECDH", public: uaKey };
	const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, ephemeral.privateKey, 256));
	const ikm = await hkdf(authSecret, shared, concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic), 32);
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
	// The last (only) record ends with the 0x02 delimiter.
	const sealed = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(plaintext, new Uint8Array([2]))),
	);
	const header = new Uint8Array(21);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, 4096);
	header[20] = asPublic.length;
	return concat(header, asPublic, sealed);
}

export async function vapidHeader(
	endpoint: string,
	keys: { publicKey: string; privateKey: string; subject: string },
	now = Date.now(),
): Promise<string> {
	const publicRaw = fromBase64url(keys.publicKey);
	const jwk: JsonWebKey = {
		kty: "EC",
		crv: "P-256",
		x: base64url(publicRaw.slice(1, 33)),
		y: base64url(publicRaw.slice(33, 65)),
		d: keys.privateKey,
	};
	const signingKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const part = (value: unknown) => base64url(encoder.encode(JSON.stringify(value)));
	const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: keys.subject })}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(unsigned)),
	);
	return `vapid t=${unsigned}.${base64url(signature)}, k=${keys.publicKey}`;
}

type PushFetch = (url: URL, init: RequestInit) => Promise<Response>;

let transport: typeof fetch | undefined;
export function setPushTransport(next: typeof fetch | undefined): void {
	transport = next;
}

export async function sendPush(
	subscription: PushSubscription,
	payload: PushPayload,
	keys: { publicKey: string; privateKey: string; subject: string },
	fetchPublic: PushFetch,
	waiting = false,
): Promise<PushResult> {
	const url = new URL(subscription.endpoint);
	if (url.protocol !== "https:") return { outcome: "gone" };
	const authorization = await vapidHeader(subscription.endpoint, keys);
	const body = await encryptPayload(subscription, encoder.encode(JSON.stringify(payload)));
	const request = {
		method: "POST",
		signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		headers: {
			authorization,
			"content-encoding": "aes128gcm",
			"content-type": "application/octet-stream",
			ttl: String(waiting ? WAITING_KEPT_S : NEWS_KEPT_S),
			urgency: "high",
		},
		body,
	};
	let response: Response;
	try {
		response = await (transport ?? fetchPublic)(url, request);
	} catch (error) {
		return { outcome: "later", status: 0, error };
	}
	if (response.status === 404 || response.status === 410) return { outcome: "gone" };
	if (response.ok) return { outcome: "sent" };
	const asked = Number(response.headers.get("retry-after") ?? Number.NaN) * 1_000;
	return {
		outcome: response.status === 429 || response.status >= 500 ? "later" : "refused",
		status: response.status,
		...(asked > 0 ? { waitMs: asked } : {}),
	};
}
