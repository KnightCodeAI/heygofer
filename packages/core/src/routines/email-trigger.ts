import type { Trigger } from "@heygofer/protocol";
import { mailHeaders, mailText } from "../channels/mail.ts";
import { provenSender, writtenSender } from "../channels/mail-sender.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

export const addressOf = (value: string) => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

export function mailEvent(mail: { from: string; raw: string }, botId: string): TriggerEvent {
	const headers = mailHeaders(mail.raw);
	const subject = headers.get("subject") ?? "(no subject)";
	const envelope = addressOf(mail.from);
	const from = writtenSender(headers) ?? envelope;
	const messageId = headers.get("message-id");
	const text = mailText(mail.raw.slice(0, 2_000_000)).slice(0, 200_000);
	return {
		kind: "email",
		routeKey: botId,
		title: `Email from ${from}: ${subject}`.slice(0, 200),
		text: asOutsideText(`an email from ${from}`, `From: ${from}\nSubject: ${subject}\n\n${text}`),
		fields: { from, subject, ...(messageId ? { delivery: messageId } : {}) },
		...(provenSender(mail.raw, envelope) ? {} : { unauthenticated: true }),
	};
}

export const emailMatches: TriggerMatch<"email"> = (trigger: Extract<Trigger, { kind: "email" }>, event) => {
	if (event.unauthenticated && !trigger.allowUnauthenticated) return false;
	if (
		trigger.from &&
		addressOf(trigger.from) !== event.fields.from &&
		!event.fields.from?.endsWith(`@${trigger.from.replace(/^@/, "")}`)
	)
		return false;
	return true;
};
