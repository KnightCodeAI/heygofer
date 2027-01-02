import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotsBackend, botsState } from "../src/renderer/backend.ts";

const ORIGIN = "https://heygofer.test";

async function backend(options: { tickets: string[]; good: string }) {
	const tickets = [...options.tickets];
	const used: string[] = [];
	let signedIn = true;
	vi.stubGlobal("window", {
		botsHost: {
			call: async (name: string) => {
				if (name === "bots/status") return { origin: ORIGIN, signedIn, accountId: "a1" };
				const ticket = tickets.shift();
				if (!ticket) {
					signedIn = false;
					throw new Error("The HeyGofer session ended; sign in again.");
				}
				return { ticket, expiresAt: Date.now() + 60_000 };
			},
		},
	});
	vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
		const ticket = new Headers(init.headers).get("authorization")!.replace("Ticket ", "");
		used.push(ticket);
		return ticket === options.good
			? Response.json({ ticket: "socket", expiresAt: 0 })
			: Response.json({ error: "unauthorized" }, { status: 401 });
	});
	const state = await botsState(true);
	if (state.kind !== "ready") throw new Error("not ready");
	return { api: (state.backend as BotsBackend).api, used };
}

afterEach(() => vi.unstubAllGlobals());

describe("the desktop app's calls", () => {
	it("take a fresh ticket when the server refuses the one they kept", async () => {
		const { api, used } = await backend({ tickets: ["expired", "fresh"], good: "fresh" });
		expect(await api.issueTicket({ scope: "socket" })).toMatchObject({ ticket: "socket" });
		await api.issueTicket({ scope: "socket" });
		expect(used).toEqual(["expired", "fresh", "fresh"]);
	});

	it("forget the messages kept for the last account once nobody is signed in", async () => {
		const kept = new Map([["kb.unsent:a1", "[]"]]);
		vi.stubGlobal(
			"localStorage",
			new Proxy({ removeItem: (key: string) => void kept.delete(key) }, { ownKeys: () => [...kept.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) }),
		);
		vi.stubGlobal("navigator", {});
		vi.stubGlobal("window", { botsHost: { call: async () => ({ origin: ORIGIN, signedIn: false }) } });
		expect(await botsState(true)).toEqual({ kind: "signed-out" });
		expect([...kept.keys()]).toEqual([]);
	});

	it.each([
		["the server", ["expired"]],
		["the app's own ticket request", []],
	])("answer 401 when the session has ended, as the web app's do: found by %s", async (_, tickets) => {
		const { api } = await backend({ tickets, good: "none" });
		await expect(api.issueTicket({ scope: "socket" })).rejects.toMatchObject({ status: 401 });
	});
});
