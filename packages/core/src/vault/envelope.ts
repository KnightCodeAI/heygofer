import { base64url, fromBase64url } from "../auth/util.ts";

const VERSION = "v1";
const IV_BYTES = 12;
const encoder = new TextEncoder();

// TypeScript's library types every Uint8Array's buffer as possibly shared, which Web Crypto refuses; no caller here
// holds a SharedArrayBuffer, so the bytes are taken as they are.
const plain = (bytes: Uint8Array) => bytes as Uint8Array<ArrayBuffer>;

export async function createDataKey(kek: CryptoKey): Promise<{ key: CryptoKey; wrapped: string }> {
	const key = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
		"encrypt",
		"decrypt",
	])) as CryptoKey;
	const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", key, kek, "AES-KW"));
	return { key, wrapped: base64url(wrapped) };
}

export async function unwrapDataKey(kek: CryptoKey, wrapped: string): Promise<CryptoKey> {
	return crypto.subtle.unwrapKey("raw", fromBase64url(wrapped), kek, "AES-KW", "AES-GCM", false, [
		"encrypt",
		"decrypt",
	]);
}

export async function rewrapDataKey(from: CryptoKey, to: CryptoKey, wrapped: string): Promise<string | undefined> {
	const key = await crypto.subtle
		.unwrapKey("raw", fromBase64url(wrapped), from, "AES-KW", "AES-GCM", true, ["encrypt", "decrypt"])
		.catch(() => undefined);
	return key && base64url(new Uint8Array(await crypto.subtle.wrapKey("raw", key, to, "AES-KW")));
}

export async function seal(key: CryptoKey, plaintext: Uint8Array, aad: string): Promise<string> {
	return `${VERSION}.${base64url(await sealBytes(key, plaintext, aad))}`;
}

export async function open(key: CryptoKey, sealed: string, aad: string): Promise<Uint8Array<ArrayBuffer>> {
	const [version, body, extra] = sealed.split(".");
	if (version !== VERSION || !body || extra !== undefined) throw new Error("not a sealed value");
	return openBytes(key, fromBase64url(body), aad);
}

export async function sealBytes(key: CryptoKey, plaintext: Uint8Array, aad: string): Promise<Uint8Array<ArrayBuffer>> {
	const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, plain(plaintext)),
	);
	const out = new Uint8Array(IV_BYTES + ciphertext.length);
	out.set(iv);
	out.set(ciphertext, IV_BYTES);
	return out;
}

export async function openBytes(key: CryptoKey, sealed: Uint8Array, aad: string): Promise<Uint8Array<ArrayBuffer>> {
	if (sealed.length < IV_BYTES + 16) throw new Error("sealed value too short");
	const plaintext = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: plain(sealed.subarray(0, IV_BYTES)), additionalData: encoder.encode(aad) },
		key,
		plain(sealed.subarray(IV_BYTES)),
	);
	return new Uint8Array(plaintext);
}
