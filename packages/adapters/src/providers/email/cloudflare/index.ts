import { MailNotSent } from "@heygofer/core/channels";
import { neverConnected } from "@heygofer/core/web";
import type { MailSender, OutgoingMail } from "@heygofer/ports";
import { askedWait, WAIT_MS } from "../../../channels/refused.ts";

export interface CloudflareMailConfig {
	accountId: string;
	apiToken: string;
	apiUrl?: string;
}

const NOT_SENT_RETRY_LATER = 10206;
const SUPPRESSED = 10205;

interface SendResult {
	message_id?: unknown;
	permanent_bounces?: unknown[];
	suppressed_recipients?: unknown[];
}

function errorCodes(body: string): number[] {
	try {
		const { errors } = JSON.parse(body) as { errors?: { code?: unknown }[] };
		return Array.isArray(errors) ? errors.map((error) => error?.code).filter((code) => typeof code === "number") : [];
	} catch {
		return [];
	}
}

export function cloudflareMail(config: CloudflareMailConfig): MailSender {
	const url = `${config.apiUrl ?? "https://api.cloudflare.com/client/v4"}/accounts/${config.accountId}/email/sending/send`;
	return {
		async send(mail: OutgoingMail): Promise<{ messageId?: string; undelivered?: "bounced" | "suppressed" }> {
			// The API gives each mail its own Message-ID and refuses one in `headers` (email.invalid); the threading
			// headers, In-Reply-To and References, go as given.
			const headers = Object.fromEntries(
				Object.entries(mail.headers ?? {}).filter(([name]) => name.toLowerCase() !== "message-id"),
			);
			const response = await fetch(url, {
				method: "POST",
				headers: { authorization: `Bearer ${config.apiToken}`, "content-type": "application/json" },
				body: JSON.stringify({
					from: mail.from,
					to: mail.to,
					// Reply-To goes as its own field: the API refuses it among `headers` (email.invalid, found live).
					...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
					subject: mail.subject,
					text: mail.text,
					...(Object.keys(headers).length ? { headers } : {}),
					...(mail.attachments?.length
						? {
								attachments: mail.attachments.map((file) => ({
									filename: file.filename,
									type: file.type,
									disposition: "attachment",
									content: Buffer.from(file.content).toString("base64"),
								})),
							}
						: {}),
				}),
				signal: AbortSignal.timeout(30_000),
			}).catch((error: unknown) => {
				if (neverConnected(error))
					throw new MailNotSent("the mail provider could not be reached", { cause: error, waitMs: WAIT_MS });
				throw error;
			});
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				const codes = errorCodes(body);
				const code = codes.length ? ` (code ${codes.join(", ")})` : "";
				const said = `mail provider answered ${response.status}${code}: ${body.slice(0, 300)}`;
				if (response.status >= 500 || response.status === 408) throw new Error(said);
				if (codes.includes(SUPPRESSED)) return { undelivered: "suppressed" };
				const later = response.status === 429 || codes.includes(NOT_SENT_RETRY_LATER);
				throw new MailNotSent(said, later ? { waitMs: askedWait(response) } : {});
			}
			const { result } = (await response.json().catch(() => ({}))) as { result?: SendResult };
			if (result?.permanent_bounces?.length) return { undelivered: "bounced" };
			if (result?.suppressed_recipients?.length) return { undelivered: "suppressed" };
			const messageId = result?.message_id;
			return typeof messageId === "string" ? { messageId } : {};
		},
	};
}
