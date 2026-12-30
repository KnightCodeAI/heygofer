import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import type { Socket } from "node:net";
import type { Duplex, Readable } from "node:stream";
import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	DeleteObjectsCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
	UploadPartCommand,
} from "@aws-sdk/client-s3";
import type { ObjectStorage } from "@heygofer/ports";

export interface S3Config {
	bucket: string;
	endpoint?: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	pathStyle: boolean;
	prefix: string;
}

const PART_BYTES = 16 * 1024 * 1024;
const PART_CONCURRENCY = 3;
const DELETE_BATCH = 1000;
const IDLE_SOCKET_TIMEOUT_MS = 60_000;
const MAX_SOCKETS = 50;

export function createS3ObjectStorage(config: S3Config): ObjectStorage {
	const client = new S3Client({
		region: config.region,
		...(config.endpoint ? { endpoint: config.endpoint } : {}),
		forcePathStyle: config.pathStyle,
		credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
		// Checksums only where the protocol requires them; not every S3-compatible service accepts the newer ones.
		requestChecksumCalculation: "WHEN_REQUIRED",
		responseChecksumValidation: "WHEN_REQUIRED",
		requestHandler: idleRequestHandler(IDLE_SOCKET_TIMEOUT_MS),
	});
	const Bucket = config.bucket;
	const full = (key: string) => `${config.prefix}${key}`;

	return {
		async put(key, body) {
			const Key = full(key);
			const source = parts(body instanceof Uint8Array ? once(body) : body, PART_BYTES)[Symbol.asyncIterator]();
			try {
				const first = await source.next();
				const second = first.done ? first : await source.next();
				if (second.done) {
					const bytes = first.done ? new Uint8Array(0) : first.value;
					await client.send(new PutObjectCommand({ Bucket, Key, Body: bytes, ContentLength: bytes.length }));
					return;
				}
				const { UploadId } = await client.send(new CreateMultipartUploadCommand({ Bucket, Key }));
				if (!UploadId) throw new Error("Object storage did not start a multipart upload");
				try {
					const uploaded = await uploadParts(
						[(first as IteratorYieldResult<Uint8Array>).value, second.value],
						source,
						async (bytes, PartNumber) => {
							const { ETag } = await client.send(
								new UploadPartCommand({ Bucket, Key, UploadId, PartNumber, Body: bytes, ContentLength: bytes.length }),
							);
							if (!ETag) throw new Error("Object storage did not acknowledge an upload part");
							return { ETag, PartNumber };
						},
					);
					await client.send(
						new CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: uploaded } }),
					);
				} catch (error) {
					await client
						.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }))
						.catch((abort: unknown) => console.error("s3: abort failed", abort));
					throw error;
				}
			} finally {
				await source.return?.(undefined);
			}
		},

		async get(key) {
			try {
				const { Body } = await client.send(new GetObjectCommand({ Bucket, Key: full(key) }));
				if (!Body) throw new Error("Object storage returned no body");
				return Body as Readable;
			} catch (error) {
				if (missing(error)) return undefined;
				throw error;
			}
		},

		async has(key) {
			try {
				await client.send(new HeadObjectCommand({ Bucket, Key: full(key) }));
				return true;
			} catch (error) {
				if (missing(error)) return false;
				throw error;
			}
		},

		async *list(prefix) {
			let ContinuationToken: string | undefined;
			do {
				const page = await client.send(
					new ListObjectsV2Command({
						Bucket,
						Prefix: full(prefix),
						...(ContinuationToken ? { ContinuationToken } : {}),
					}),
				);
				for (const object of page.Contents ?? [])
					if (object.Key?.startsWith(config.prefix)) yield object.Key.slice(config.prefix.length);
				ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
			} while (ContinuationToken);
		},

		async delete(keys) {
			for (let start = 0; start < keys.length; start += DELETE_BATCH) {
				const { Errors } = await client.send(
					new DeleteObjectsCommand({
						Bucket,
						Delete: {
							Quiet: true,
							Objects: keys.slice(start, start + DELETE_BATCH).map((key) => ({ Key: full(key) })),
						},
					}),
				);
				if (Errors?.length)
					throw new Error(`Object storage could not delete ${Errors.length} objects (${Errors[0]!.Code ?? "unknown"})`);
			}
		},
	};
}

function missing(error: unknown): boolean {
	const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } };
	if (failure.name === "NoSuchBucket") return false;
	return failure.name === "NoSuchKey" || failure.name === "NotFound" || failure.$metadata?.httpStatusCode === 404;
}

/**
 * Makes this the only owner of the socket's inactivity timer. The SDK and Node's agent call `setTimeout` on sockets to
 * re-arm it, turn it off, or attach a callback that destroys the socket even while its reader paused it; those calls
 * do nothing here, and the timeout event reaches only this handler.
 */
function failWhenIdle<T extends Duplex | null | undefined>(socket: T, idleMs: number): T {
	if (!socket) return socket;
	const tcp = socket as unknown as Socket;
	const arm = tcp.setTimeout.bind(tcp);
	let waitedOnReader = false;
	const onIdle = () => {
		if (tcp.isPaused() || waitedOnReader) {
			waitedOnReader = tcp.isPaused();
			arm(idleMs);
			return;
		}
		tcp.destroy(Object.assign(new Error(`Object storage sent nothing for ${idleMs} ms`), { code: "ETIMEDOUT" }));
	};
	arm(idleMs);
	tcp.setTimeout = () => tcp;
	const emit = tcp.emit.bind(tcp);
	tcp.emit = ((event: string | symbol, ...args: unknown[]) => {
		if (event !== "timeout") return emit(event, ...args);
		onIdle();
		return true;
	}) as typeof tcp.emit;
	return socket;
}

function idleRequestHandler(idleMs: number) {
	const options = { keepAlive: true, maxSockets: MAX_SOCKETS };
	class IdleHttpAgent extends HttpAgent {
		override createConnection(...args: Parameters<HttpAgent["createConnection"]>) {
			return failWhenIdle(super.createConnection(...args), idleMs);
		}
	}
	class IdleHttpsAgent extends HttpsAgent {
		override createConnection(...args: Parameters<HttpsAgent["createConnection"]>) {
			return failWhenIdle(super.createConnection(...args), idleMs);
		}
	}
	return { httpAgent: new IdleHttpAgent(options), httpsAgent: new IdleHttpsAgent(options) };
}

async function* once(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
	yield bytes;
}

async function* parts(source: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
	let held: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of source) {
		let rest = chunk;
		while (length + rest.length >= size) {
			const take = size - length;
			held.push(rest.subarray(0, take));
			yield concat(held, size);
			held = [];
			length = 0;
			rest = rest.subarray(take);
		}
		if (rest.length) {
			held.push(rest.slice());
			length += rest.length;
		}
	}
	if (length) yield concat(held, length);
}

function concat(pieces: Uint8Array[], length: number): Uint8Array {
	const out = new Uint8Array(length);
	let at = 0;
	for (const piece of pieces) {
		out.set(piece, at);
		at += piece.length;
	}
	return out;
}

async function uploadParts<T>(
	read: readonly Uint8Array[],
	source: AsyncIterator<Uint8Array>,
	upload: (bytes: Uint8Array, partNumber: number) => Promise<T>,
): Promise<T[]> {
	const answers: T[] = [];
	const sending = new Set<Promise<void>>();
	let failure: { error: unknown } | undefined;
	const start = (bytes: Uint8Array, partNumber: number) => {
		const sent: Promise<void> = upload(bytes, partNumber)
			.then(
				(answer) => {
					answers[partNumber - 1] = answer;
				},
				(error: unknown) => {
					failure ??= { error };
				},
			)
			.finally(() => sending.delete(sent));
		sending.add(sent);
	};
	try {
		for (let partNumber = 1; ; partNumber += 1) {
			while (sending.size >= PART_CONCURRENCY && !failure) await Promise.race(sending);
			if (failure) break;
			const next =
				partNumber <= read.length ? { done: false as const, value: read[partNumber - 1]! } : await source.next();
			if (next.done || failure) break;
			start(next.value, partNumber);
		}
	} finally {
		await Promise.all(sending);
	}
	if (failure) throw failure.error;
	return answers;
}
