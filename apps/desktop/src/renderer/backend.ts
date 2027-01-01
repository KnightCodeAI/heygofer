import {
	type ApiClient,
	createApiClient,
	createFakeBackend,
	defaultSeed,
	realtimeClock,
	type WebSocketLike,
} from "@heygofer/protocol";
import { TEMPLATES } from "@heygofer/protocol/templates";
import { UnsentMessages } from "@heygofer/ui/unsent";
import { useEffect, useState } from "react";
import type { Host } from "../shared/host-protocol.ts";

declare global {
	interface Window {
		botsHost: Host;
	}
}

export const host = (): Host => window.botsHost;

export interface BotsBackend {
	api: ApiClient;
	connect: () => WebSocketLike;
	accountId?: string;
}

export type BotsState = { kind: "loading" } | { kind: "signed-out" } | { kind: "ready"; backend: BotsBackend };

function fakeBackend(): BotsBackend {
	const seed = defaultSeed();
	if (seed.templates.length === 0) seed.templates = TEMPLATES;
	const fake = createFakeBackend(seed, { clock: realtimeClock() });
	return { api: createApiClient(fake.fetch, "https://bots.knightcode.dev"), connect: () => fake.connect() };
}

function realBackend(origin: string, accountId: string): BotsBackend {
	let ticket: { ticket: string; expiresAt: number } | undefined;
	const apiTicket = async () => {
		if (!ticket || ticket.expiresAt - Date.now() < 10_000) ticket = await host().call("bots/ticket", { scope: "api" });
		return ticket.ticket;
	};
	const sendOnce: typeof fetch = async (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set("authorization", `Ticket ${await apiTicket()}`);
		return fetch(input, { ...init, headers });
	};
	const send: typeof fetch = async (input, init) => {
		try {
			const response = await sendOnce(input, init);
			if (response.status !== 401) return response;
			ticket = undefined;
			return await sendOnce(input, init);
		} catch (error) {
			if ((await host().call("bots/status", {})).signedIn) throw error;
			return Response.json({ error: "unauthorized" }, { status: 401 });
		}
	};
	const sockets = origin.replace(/^http/, "ws");
	return {
		accountId,
		api: createApiClient(send, origin),
		connect: () =>
			new WebSocket(`${sockets}/api/socket?account=${encodeURIComponent(accountId)}`) as unknown as WebSocketLike,
	};
}

let current: Promise<BotsState> | undefined;
const listeners = new Set<(state: BotsState) => void>();

async function load(): Promise<BotsState> {
	const status = await host().call("bots/status", {});
	if (!status.signedIn) {
		void navigator.clearAppBadge?.().catch(() => undefined);
		new UnsentMessages().forget();
		return { kind: "signed-out" };
	}
	if (status.origin === "fake") return { kind: "ready", backend: fakeBackend() };
	if (!status.accountId) return { kind: "signed-out" };
	return { kind: "ready", backend: realBackend(status.origin, status.accountId) };
}

export function botsState(reload = false): Promise<BotsState> {
	if (reload || !current) {
		current = load().catch((): BotsState => ({ kind: "signed-out" }));
		void current.then((state) => {
			for (const listener of listeners) listener(state);
		});
	}
	return current;
}

export function useBotsState(): BotsState {
	const [state, setState] = useState<BotsState>({ kind: "loading" });
	useEffect(() => {
		let live = true;
		void botsState().then((loaded) => live && setState(loaded));
		const listener = (next: BotsState) => live && setState(next);
		listeners.add(listener);
		return () => {
			live = false;
			listeners.delete(listener);
		};
	}, []);
	return state;
}

export async function signOutOfBots(): Promise<void> {
	await host().call("bots/signOut", {});
	location.reload();
}

export async function signInToBots(): Promise<void> {
	await host().call("bots/signIn", {});
	await botsState(true);
}
