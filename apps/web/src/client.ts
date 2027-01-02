import {
	type ApiClient,
	createApiClient,
	createFakeBackend,
	defaultSeed,
	type FakeSeed,
	matchRoute,
	realtimeClock,
	seedFrom,
	type WebSocketLike,
} from "@heygofer/protocol";
import { TEMPLATES } from "@heygofer/protocol/templates";
import { viewParam } from "@heygofer/ui";

export interface Client {
	api: ApiClient;
	connect: () => WebSocketLike;
	fakeAccountId?: string;
}

export async function createClient(): Promise<Client> {
	if (import.meta.env.VITE_FAKE !== "1")
		return {
			api: createApiClient((input, init) => fetch(input, { ...init, credentials: "same-origin" }), location.origin),
			connect: () => new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/socket`) as unknown as WebSocketLike,
		};
	const seed = await chooseSeed();
	if (seed.templates.length === 0) seed.templates = TEMPLATES;
	const fake = createFakeBackend(seed, { clock: realtimeClock() });
	const refused = new Map<string, number>();
	const turns = new Map<string, number>();
	for (const one of viewParam("refuse")?.split(",") ?? []) {
		const [route, status = "403", times] = one.split(":");
		if (route) refused.set(route, Number(status));
		if (route && times) turns.set(route, Number(times));
	}
	const [slowRoute, slowMs, slowTimes = "Infinity"] = viewParam("slow")?.split(":") ?? [];
	let slowLeft = Number(slowTimes);
	const answer: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const route = matchRoute(request.method, new URL(request.url).pathname)?.route.name;
		if (route && route === slowRoute && slowLeft-- > 0) await new Promise((resolve) => setTimeout(resolve, Number(slowMs)));
		const left = route ? (turns.get(route) ?? 1) : 0;
		if (!route || !refused.has(route) || left === 0) return fake.fetch(input, init);
		if (turns.has(route)) turns.set(route, left - 1);
		console.info(`refused ${route}`);
		return Response.json({ error: "refused", message: "Refused for this test." }, { status: refused.get(route) });
	};
	let open: ReturnType<typeof fake.connect> | undefined;
	window.addEventListener("offline", () => open?.close(1006));
	const connect = () => {
		const socket = (open = fake.connect());
		const send = socket.send.bind(socket);
		socket.send = (data) => {
			if (!navigator.onLine) return socket.close(1006);
			const frame = JSON.parse(data) as { type: string };
			const code = refused.get(frame.type) ?? 0;
			if (code >= 4000) return socket.close(code);
			send(refused.has(frame.type) ? JSON.stringify({ ...frame, type: "refused" }) : data);
		};
		return socket;
	};
	return { api: createApiClient(refused.size > 0 || slowRoute ? answer : fake.fetch, location.origin), connect, fakeAccountId: seed.account.id };
}

async function chooseSeed(): Promise<FakeSeed> {
	const name = viewParam("seed");
	if (!name || !/^[a-z][a-z-]*$/.test(name)) return defaultSeed();
	const response = await fetch(`/__seed/${name}.json`);
	if (!response.ok) throw new Error("the reference seed is not available");
	return seedFrom((await response.json()) as Partial<FakeSeed>);
}
