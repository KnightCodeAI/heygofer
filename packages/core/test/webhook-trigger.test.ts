import type { Routine } from "@heygofer/protocol";
import { describe, expect, it } from "vitest";
import { routineInput } from "../src/routines/fire.ts";
import { filterPath, webhookEventOf, webhookMatches, webhookSkip, withoutBodyValues } from "../src/routines/webhook.ts";

const deploy = (
	headers: Record<string, string> = {},
	body: unknown = {
		type: "deployment.completed",
		data: { environment: "production", count: 3, ok: true, items: [{ id: "a1" }] },
	},
) => webhookEventOf({ id: "wh_1", body: JSON.stringify(body), headers });

describe("webhookEventOf", () => {
	it("reads the type from the sender's event header first, then the body, and the delivery id from its header", () => {
		expect(deploy().fields).toMatchObject({
			id: "wh_1",
			type: "deployment.completed",
			"f:data.environment": "production",
			"f:data.count": "3",
			"f:data.ok": "true",
			"f:data.items.0.id": "a1",
		});
		expect(deploy().title).toBe("Webhook wh_1: deployment.completed");
		const github = deploy({ "x-github-event": "push", "x-github-delivery": "d-123" });
		expect(github.fields).toMatchObject({ type: "push", delivery: "d-123" });
		expect(deploy({ "svix-id": "msg_9" }).fields.delivery).toBe("msg_9");
		const plain = webhookEventOf({ id: "wh_1", body: "not json" });
		expect(plain.fields).toEqual({ id: "wh_1" });
		expect(plain.text).toContain("not json");
	});

	it("keeps the body's values only for matching: a run keeps the type and delivery, not them", () => {
		const kept = withoutBodyValues(deploy({ "webhook-id": "w1" }));
		expect(kept.fields).toEqual({ id: "wh_1", type: "deployment.completed", delivery: "w1" });
	});
});

describe("webhookSkip", () => {
	it("takes any request with no type or filter, and says why one is left out", () => {
		expect(webhookMatches({ kind: "webhook", id: "wh_1" }, deploy())).toBe(true);
		expect(webhookSkip({ kind: "webhook", id: "wh_2" }, deploy())).toBe("it is another routine's webhook");
		expect(webhookSkip({ kind: "webhook", eventType: "deployment.failed" }, deploy())).toBe(
			'its type is "deployment.completed", and the routine takes only "deployment.failed"',
		);
		expect(webhookSkip({ kind: "webhook", eventType: "x" }, webhookEventOf({ id: "wh_1", body: "{}" }))).toBe(
			'it names no type, and the routine takes only "x"',
		);
	});

	it("matches every filter by dotted path or JSON pointer, compared as text", () => {
		const filters = [
			{ path: "data.environment", equals: "production" },
			{ path: "/data/count", equals: "3" },
			{ path: "$.data.items.0.id", equals: "a1" },
		];
		expect(webhookSkip({ kind: "webhook", eventType: "deployment.completed", filters }, deploy())).toBeUndefined();
		expect(webhookSkip({ kind: "webhook", filters: [{ path: "data.environment", equals: "staging" }] }, deploy())).toBe(
			'its data.environment is "production", and the routine takes only data.environment = staging',
		);
		expect(webhookSkip({ kind: "webhook", filters: [{ path: "data.region", equals: "eu" }] }, deploy())).toBe(
			"it has no data.region, and the routine takes only data.region = eu",
		);
		expect(filterPath("/a~1b/c~0d")).toBe("a/b.c~d");
	});
});

describe("a webhook run's request id", () => {
	const routine = {
		id: "rt_1",
		name: "Deploys",
		prompt: "Look at the deploy.",
		triggers: [{ kind: "webhook", id: "wh_1" }],
	} as unknown as Routine;
	const idOf = async (headers: Record<string, string>, body?: unknown) =>
		(
			await routineInput(routine, {
				firedAt: 1,
				title: "t",
				startedBy: "webhook",
				lateMs: 0,
				event: withoutBodyValues(deploy(headers, body)),
			})
		).requestId;

	it("is named by the delivery id when the sender gives one, else each post is a new run", async () => {
		expect(await idOf({ "webhook-id": "w1" })).toBe(await idOf({ "webhook-id": "w1" }, { type: "other" }));
		expect(await idOf({ "webhook-id": "w1" })).not.toBe(await idOf({ "webhook-id": "w2" }));
		expect(await idOf({})).not.toBe(await idOf({}));
	});
});
