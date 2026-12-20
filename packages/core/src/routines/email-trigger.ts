import type { Trigger } from "@heygofer/protocol";
import { mailHeaders, mailText } from "../channels/mail.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

const RECEIVER = "mx.cloudflare.net";

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

export function authenticated(headers: Map<string, string>, from: string): boolean {
	const results = (headers.get("authentication-results") ?? "")
		.replace(/"(?:\\.|[^"\\])*"/g, "")
		.replace(/\([^()]*\)/g, "");
	if (/["()\\]/.test(results)) return false;
	const [server, ...checks] = results
		.toLowerCase()
		.split(";")
		.map((part) => part.trim());
	if (server?.split(/\s/)[0] !== RECEIVER) return false;
	const domain = domainOf(from);
	const under = (parent: string | undefined) =>
		parent?.includes(".") === true && (domain === parent || domain.endsWith(`.${parent}`));
	return checks.some((check) => {
		const of = (name: string) =>
			check
				.split(/\s+/)
				.find((word) => word.startsWith(`${name}=`))
				?.slice(name.length + 1);
		if (of("spf") === "pass") return of("smtp.helo") === undefined && domainOf(of("smtp.mailfrom") ?? from) === domain;
		if (of("dkim") === "pass") return under(of("header.d") ?? of("header.i")?.replace(/^.*@/, ""));
		return of("dmarc") === "pass" && of("header.from") === domain;
	});
}

export const addressOf = (value: string) => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase();

export function mailEvent(mail: { from: string; raw: string }, botId: string): TriggerEvent {
	const headers = mailHeaders(mail.raw);
	const subject = headers.get("subject") ?? "(no subject)";
	const from = addressOf(mail.from);
	const text = mailText(mail.raw.slice(0, 2_000_000)).slice(0, 200_000);
	return {
		kind: "email",
		routeKey: botId,
		title: `Email from ${from}: ${subject}`.slice(0, 200),
		text: asOutsideText(`an email from ${from}`, `From: ${from}\nSubject: ${subject}\n\n${text}`),
		fields: { from, subject },
		...(authenticated(headers, from) ? {} : { unauthenticated: true }),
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
