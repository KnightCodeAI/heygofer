import type { Trigger } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { bool, compile, nullable, num, obj, opt, type Static, str } from "@knightcode/schema";
import { hmacHex, sameSignature } from "../auth/util.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

const open = { open: true } as const;
const text = () => opt(nullable(str()));
const issueFields = {
	number: opt(num()),
	title: opt(str()),
	body: text(),
	html_url: opt(str()),
	pull_request: opt(obj({}, open)),
};
const PAYLOAD = obj(
	{
		action: opt(str()),
		repository: opt(obj({ full_name: opt(str()) }, open)),
		sender: opt(obj({ id: opt(num()), login: opt(str()) }, open)),
		installation: opt(obj({ id: opt(num()) }, open)),
		pull_request: opt(
			obj({ ...issueFields, merged: opt(nullable(bool())), base: opt(obj({ ref: opt(str()) }, open)) }, open),
		),
		issue: opt(obj(issueFields, open)),
		review: opt(obj({ state: opt(str()), body: text() }, open)),
		comment: opt(obj({ body: text(), performed_via_github_app: opt(nullable(obj({ id: opt(num()) }, open))) }, open)),
		check_suite: opt(obj({ conclusion: text(), head_branch: text() }, open)),
	},
	open,
);
type Payload = Static<typeof PAYLOAD>;
const payloadCheck = compile(PAYLOAD);

function parsePayload(raw: string): Payload | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	return payloadCheck.check(value) ? value : undefined;
}

export function eventName(event: string, payload: Payload): string | undefined {
	const action = payload.action;
	switch (event) {
		case "pull_request":
			if (action === "opened") return "pr.opened";
			if (action === "synchronize") return "pr.pushed";
			if (action === "closed") return payload.pull_request?.merged ? "pr.merged" : "pr.closed";
			if (action === "review_requested") return "pr.review_requested";
			return undefined;
		case "pull_request_review":
			if (action !== "submitted") return undefined;
			if (payload.review?.state === "approved") return "pr.approved";
			if (payload.review?.state === "changes_requested") return "pr.changes_requested";
			return "pr.reviewed";
		case "pull_request_review_comment":
			return action === "created" ? "pr.inline_comment" : undefined;
		case "pull_request_review_thread":
			return action === "resolved"
				? "pr.thread_resolved"
				: action === "unresolved"
					? "pr.thread_unresolved"
					: undefined;
		case "issue_comment":
			if (action !== "created") return undefined;
			return payload.issue?.pull_request ? "pr.comment" : "issue.comment";
		case "issues":
			return action === "opened" ? "issue.opened" : action === "assigned" ? "issue.assigned" : undefined;
		case "check_suite":
			if (action !== "completed") return undefined;
			return payload.check_suite?.conclusion === "success" ? "ci.passed" : "ci.failed";
		default:
			return undefined;
	}
}

function describe(name: string, payload: Payload): { title: string; text: string; branch?: string; user?: string } {
	const repo = payload.repository?.full_name ?? "";
	const pr = payload.pull_request ?? (payload.issue?.pull_request ? payload.issue : undefined);
	const issue = payload.issue;
	const user = payload.sender?.login;
	const branch = payload.pull_request?.base?.ref ?? payload.check_suite?.head_branch ?? undefined;
	const number = pr?.number ?? issue?.number;
	const title = `${name} ${number ? `#${number} ` : ""}in ${repo}`;
	const body = [
		`event: ${name}`,
		`repository: ${repo}`,
		number ? `number: ${number}` : undefined,
		(pr?.title ?? issue?.title) ? `title: ${pr?.title ?? issue?.title}` : undefined,
		user ? `by: ${user}` : undefined,
		branch ? `branch: ${branch}` : undefined,
		payload.comment?.body ? `comment:\n${payload.comment.body}` : undefined,
		payload.review?.body ? `review:\n${payload.review.body}` : undefined,
		pr?.body ? `description:\n${pr.body}` : issue?.body ? `description:\n${issue.body}` : undefined,
		(pr?.html_url ?? issue?.html_url) ? `url: ${pr?.html_url ?? issue?.html_url}` : undefined,
	].filter(Boolean);
	return { title, text: body.join("\n"), ...(branch ? { branch } : {}), ...(user ? { user } : {}) };
}

export type GithubDelivery =
	| { kind: "installation"; action: string; installation: string; senderId?: string }
	| { kind: "event"; event: TriggerEvent }
	| { kind: "none" };

export async function githubDelivery(
	input: { event: string; signature: string; raw: string; delivery?: string | undefined },
	app: { webhookSecret: string | undefined; appId: string | undefined },
): Promise<GithubDelivery | undefined> {
	if (!app.webhookSecret || !input.signature.startsWith("sha256=")) return undefined;
	if (!sameSignature(input.signature.slice(7), await hmacHex(app.webhookSecret, input.raw))) return undefined;
	const payload = parsePayload(input.raw);
	if (!payload) return { kind: "none" };
	if (input.event === "installation") {
		const installation = String(payload.installation?.id ?? "");
		if (!installation) return { kind: "none" };
		return {
			kind: "installation",
			action: String(payload.action ?? ""),
			installation,
			...(payload.sender?.id !== undefined ? { senderId: String(payload.sender.id) } : {}),
		};
	}
	const name = eventName(input.event, payload);
	const repo = payload.repository?.full_name;
	if (!name || !repo) return { kind: "none" };
	if (app.appId && String(payload.comment?.performed_via_github_app?.id ?? "") === app.appId) return { kind: "none" };
	const { title, text, branch, user } = describe(name, payload);
	return {
		kind: "event",
		event: {
			kind: "github",
			routeKey: repo.toLowerCase(),
			title,
			text: asOutsideText("GitHub", text),
			fields: {
				event: name,
				branch,
				user,
				installation: String(payload.installation?.id ?? ""),
				...(input.delivery ? { delivery: input.delivery } : {}),
			},
		},
	};
}

export async function recordInstallation(
	sql: Sql,
	delivery: Extract<GithubDelivery, { kind: "installation" }>,
): Promise<void> {
	if (delivery.action === "deleted") {
		await sql.query("DELETE FROM source_control_installations WHERE installation_id = $1", [delivery.installation]);
		return;
	}
	if (delivery.action !== "created" || delivery.senderId === undefined) return;
	await sql.query(
		"INSERT INTO source_control_installations (installation_id, account_id) SELECT $1, account_id FROM identities WHERE provider = 'github' AND subject = $2 ON CONFLICT DO NOTHING",
		[delivery.installation, delivery.senderId],
	);
}

export const githubMatches: TriggerMatch<"github"> = (trigger: Extract<Trigger, { kind: "github" }>, event) => {
	if (trigger.repo.toLowerCase() !== event.routeKey) return false;
	if (!trigger.events.includes(event.fields.event ?? "")) return false;
	if (trigger.branch && event.fields.branch !== trigger.branch) return false;
	if (trigger.users?.length && !trigger.users.some((user) => user.toLowerCase() === event.fields.user?.toLowerCase()))
		return false;
	return true;
};
