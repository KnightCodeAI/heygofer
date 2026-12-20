import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChannelFilesConfig, receiveChannelFiles } from "../src/bots/channel-files.ts";
import { SCOPES, SLACK_NAME_TTL_MS, slack } from "../src/providers/messaging/slack/index.ts";

let server: Server | undefined;
afterEach(async () => {
	vi.restoreAllMocks();
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

async function slackApi(known: boolean) {
	const asked: string[] = [];
	server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://slack");
		asked.push(`${url.pathname}?${url.searchParams}`);
		const body = !known
			? { ok: false, error: "not_found" }
			: url.pathname === "/conversations.info"
				? { ok: true, channel: { name: "deploys" } }
				: { ok: true, user: { real_name: "Asha Rao", profile: { display_name: "asha" } } };
		response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const app = slack({
		apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
		sessionSecret: "unused",
		appOrigin: "https://bots.example",
		token: async () => "xoxb-test",
	});
	return { app, asked };
}

describe("a Slack notice", () => {
	it("posts as the app, with no bot's name", async () => {
		const posted: Record<string, unknown>[] = [];
		server = createServer((request, response) => {
			let raw = "";
			request.on("data", (chunk) => (raw += chunk));
			request.on("end", () => {
				posted.push({ path: request.url, ...(JSON.parse(raw || "{}") as Record<string, unknown>) });
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ts: "1.1" }));
			});
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const app = slack({
			apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
			sessionSecret: "unused",
			appOrigin: "https://bots.example",
			token: async () => "xoxb-test",
			canRename: async () => true,
		});
		await app.notice("acct", "T8:C5", "Linked.");
		expect(posted).toEqual([{ path: "/chat.postMessage", channel: "C5", text: "Linked." }]);
	});
});

describe("Slack channel and user names", () => {
	it("asks Slack once per account and workspace within the cache time, again after it", async () => {
		const { app, asked } = await slackApi(true);
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		const events = await Promise.all(
			["acct-a", "acct-a", "acct-a"].map(async (account) => ({
				channel: await app.channelName(account, "T1:C7"),
				user: await app.userName(account, "T1", "U7"),
			})),
		);
		expect(events).toEqual(Array(3).fill({ channel: "deploys", user: "asha" }));
		expect(asked).toEqual(["/conversations.info?channel=C7", "/users.info?user=U7"]);
		expect(await app.channelName("acct-b", "T1:C7")).toBe("deploys");
		expect(await app.channelName("acct-a", "T2:C7")).toBe("deploys");
		expect(asked).toHaveLength(4);
		clock.mockReturnValue(now + SLACK_NAME_TTL_MS + 1);
		expect(await app.channelName("acct-a", "T1:C7")).toBe("deploys");
		expect(asked).toHaveLength(5);
	});

	it("does not keep a name Slack did not give", async () => {
		const { app, asked } = await slackApi(false);
		expect(await app.userName("acct", "T1", "U9")).toBeUndefined();
		expect(await app.userName("acct", "T1", "U9")).toBeUndefined();
		expect(asked).toHaveLength(2);
		expect(await app.channelName("acct", "T1")).toBeUndefined();
		expect(asked).toHaveLength(2);
	});
});

describe("files people send on Slack", () => {
	it("keeps a file, and never the sign-in page Slack sends in its place, saying how to fix it", async () => {
		server = createServer((request, response) => {
			const page = request.url === "/api/locked/plan.png" || request.url === "/api/own.html";
			response.writeHead(200, { "content-type": page ? "text/html; charset=utf-8" : "image/png" });
			response.end(page ? "<!DOCTYPE html><title>Slack</title>" : "PNG");
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
		const app = slack({ sessionSecret: "s", appOrigin: "https://bots.example", apiUrl, token: async () => "xoxb" });
		const load = (path: string) => () => app.download("a", "T1", `${apiUrl}/${path}`);
		expect(new TextDecoder().decode(await load("open/plan.png")())).toBe("PNG");
		expect(new TextDecoder().decode(await load("own.html")())).toContain("<title>Slack");
		const { heard, kept } = await receiveChannelFiles({} as ChannelFilesConfig, { accountId: "a", botId: "b" }, [
			{ name: "plan.png", mime: "image/png", load: load("locked/plan.png") },
		]);
		expect(kept).toEqual([]);
		expect(heard).toEqual([
			expect.stringMatching(
				/^\(plan\.png could not be fetched\. Slack sent its sign-in page[^]*choose Reinstall under Slack/,
			),
		]);
	});

	it("asks for what files and private channels need, and the app's manifest allows it", () => {
		const manifest = readFileSync(new URL("../../../infra/slack-app.yml", import.meta.url), "utf8");
		const allowed = [...manifest.matchAll(/^ {6}- ([a-z_.]+:[a-z_.]+)\r?$/gm)].map((match) => match[1]).sort();
		expect(SCOPES.split(",").sort()).toEqual(allowed);
		expect(manifest).toMatch(/- message\.groups/);
	});
});
