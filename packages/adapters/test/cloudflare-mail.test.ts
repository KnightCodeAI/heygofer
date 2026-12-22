import { createServer, type Server } from "node:http";
import { afterEach, expect, it } from "vitest";
import { MailNotSent } from "@heygofer/core/channels";
import { cloudflareMail } from "../src/providers/email/cloudflare/index.ts";

let server: Server | undefined;
afterEach(async () => {
	await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
	server = undefined;
});

async function emailApi(status: number, answerHeaders: Record<string, string> = {}, answer?: string) {
	const seen: { path: string; authorization?: string; body: Record<string, unknown> }[] = [];
	server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			seen.push({
				path: request.url ?? "",
				authorization: request.headers.authorization,
				body: JSON.parse(body) as Record<string, unknown>,
			});
			const headers = (seen.at(-1)!.body.headers ?? {}) as Record<string, string>;
			if (Object.keys(headers).some((name) => ["message-id", "reply-to"].includes(name.toLowerCase()))) {
				response
					.writeHead(400, { "content-type": "application/json" })
					.end('{"success":false,"errors":[{"code":10202,"message":"email.sending.error.email.invalid"}]}');
				return;
			}
			response
				.writeHead(status, { "content-type": "application/json", ...answerHeaders })
				.end(
					answer ??
						(status === 200
							? '{"success":true,"result":{"message_id":"<cf-given@bots.knightcode.dev>","queued":["ada@example.com"]}}'
							: '{"success":false,"errors":[{"message":"domain not onboarded"}]}'),
				);
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

it("sends a chart as a base64 attachment, with the mail's threading headers", async () => {
	const api = await emailApi(200);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	await sender.send({
		from: "charts.ada@bots.knightcode.dev",
		to: "ada@example.com",
		subject: "Re: Numbers",
		text: "[Chart: Sales]",
		headers: { "In-Reply-To": "<m1@example.com>" },
		attachments: [{ filename: "chart-1.png", type: "image/png", content: png }],
	});
	expect(api.seen).toEqual([
		{
			path: "/accounts/cf-account/email/sending/send",
			authorization: "Bearer cf-token",
			body: {
				from: "charts.ada@bots.knightcode.dev",
				to: "ada@example.com",
				subject: "Re: Numbers",
				text: "[Chart: Sales]",
				headers: { "In-Reply-To": "<m1@example.com>" },
				attachments: [
					{
						filename: "chart-1.png",
						type: "image/png",
						disposition: "attachment",
						content: Buffer.from(png).toString("base64"),
					},
				],
			},
		},
	]);
});

it("leaves out a Message-ID header, which the API refuses (it gives each mail its own)", async () => {
	const api = await emailApi(200);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	await sender.send({
		from: "ada.bot@bots.knightcode.dev",
		to: "ada@example.com",
		subject: "Hi",
		text: "Hello",
		headers: {
			"Message-ID": "<new@bots.knightcode.dev>",
			"In-Reply-To": "<m1@example.com>",
			References: "<m1@example.com>",
		},
	});
	expect(api.seen.map((request) => request.body.headers)).toEqual([
		{ "In-Reply-To": "<m1@example.com>", References: "<m1@example.com>" },
	]);
});

it("throws when the API refuses the mail", async () => {
	const api = await emailApi(403);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	await expect(
		sender.send({ from: "a@bots.knightcode.dev", to: "b@example.com", subject: "Hi", text: "Hello" }),
	).rejects.toThrow(/answered 403: .*domain not onboarded/);
});

it("tells a mail that never went out from one that may have, and when to try it again", async () => {
	const failure = async (url: string) =>
		cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: url })
			.send({ from: "a@bots.knightcode.dev", to: "b@example.com", subject: "Hi", text: "Hello" })
			.then(() => undefined)
			.catch((error: unknown) => error as MailNotSent);
	const answered = async (status: number, headers?: Record<string, string>, answer?: string) => {
		const api = await emailApi(status, headers, answer);
		const error = await failure(api.url);
		await new Promise((resolve) => server!.close(resolve));
		server = undefined;
		return [error instanceof MailNotSent, error?.waitMs];
	};
	expect(await answered(400)).toEqual([true, undefined]);
	expect(await answered(429, { "retry-after": "20" })).toEqual([true, 20_000]);
	expect(await answered(400, {}, '{"success":false,"errors":[{"code":10001}],"messages":[{"code":10205}]}')).toEqual([
		true,
		undefined,
	]);
	expect(await answered(409, {}, '{"success":false,"errors":[{"code":10206}]}')).toEqual([true, 5_000]);
	for (const [status, said, undelivered] of [
		[200, '{"success":true,"result":{"message_id":"<m>","permanent_bounces":["b@example.com"]}}', "bounced"],
		[200, '{"success":true,"result":{"message_id":"<m>","suppressed_recipients":["b@example.com"]}}', "suppressed"],
		[400, '{"success":false,"errors":[{"code":10205,"message":"recipients suppressed"}]}', "suppressed"],
	] as const) {
		const api = await emailApi(status, {}, said);
		const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
		expect(await sender.send({ from: "a@x.dev", to: "b@example.com", subject: "Hi", text: "Hello" })).toEqual({
			undelivered,
		});
		await new Promise((resolve) => server!.close(resolve));
		server = undefined;
	}
	expect(await answered(502)).toEqual([false, undefined]);
	const { url: closed } = await emailApi(200);
	await new Promise((resolve) => server!.close(resolve));
	server = undefined;
	const gone = await failure(closed);
	expect([gone instanceof MailNotSent, gone?.waitMs]).toEqual([true, 5_000]);
});

it("sends Reply-To as its own field and says which Message-ID the API gave the mail", async () => {
	const api = await emailApi(200);
	const sender = cloudflareMail({ accountId: "cf-account", apiToken: "cf-token", apiUrl: api.url });
	const sent = await sender.send({
		from: "Ada <raghav@bots.knightcode.dev>",
		to: "kim@example.com",
		subject: "Hi",
		text: "Hello",
		headers: { "Message-ID": "<ours@bots.knightcode.dev>" },
		replyTo: "raghav+ada@bots.knightcode.dev",
	});
	expect(api.seen[0]!.body).toMatchObject({
		from: "Ada <raghav@bots.knightcode.dev>",
		reply_to: "raghav+ada@bots.knightcode.dev",
	});
	expect(api.seen[0]!.body).not.toHaveProperty("headers");
	expect(sent).toEqual({ messageId: "<cf-given@bots.knightcode.dev>" });
});
