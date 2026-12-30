import { applyImmutable, type Op } from "@knightcode/chord/delta";
import { botNudges, fireDue, nudgeAppEvent, runNudges } from "@heygofer/adapters";
import { setRoutineClock } from "@heygofer/core/routines";
import type { ObservationProvider } from "@heygofer/core/nudges";
import { type ApiClient, type Approval, type ConversationView, type Entry, isReminder, type Note, type PreparedWork, type RouteRequest, type SourceCoverage } from "@heygofer/protocol";
import type { Simulator } from "./judge.ts";
import type { UserScript } from "./scenario.ts";
import type { Stack } from "./stack.ts";
import { record } from "./trace.ts";

export interface Interaction {
	kind: "question" | "approval" | "follow-up" | "chat" | "secret" | "method" | "handoff" | "unanswered" | "stalled";
	text: string;
	answer?: string;
	reply?: string;
	action?: string;
	requestKind?: "otp" | "payment" | "password";
	entered?: Array<"login" | "code">;
	at: number;
}

export type ProactivityView = { issues: PreparedWork[]; coverage: SourceCoverage[] };

export type ChatEntry = Extract<Entry, { kind: "message" }>;

export const noteText = (note: Note) => `${note.description}\n${note.body}`.trim();

export interface AskOptions {
	attach?: string[];
	replyToMessageId?: string;
}

export interface Session {
	ask(text: string, options?: AskOptions): Promise<void>;
	fromChatApp(text: string): Promise<void>;
	followUp(): Promise<void>;
	sayTogether(texts: string[]): Promise<void>;
	interruptWhen(first: string, ready: () => Promise<boolean>): Promise<void>;
	sayDuringWithAttachments(first: string, interjection: string, attach: string[]): Promise<void>;
	upload(name: string, bytes: Buffer, mimeType?: string): Promise<string>;
	api(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
	bots: ApiClient;
	messages(): ChatEntry[];
	notes(): Promise<Note[]>;
	proactivity: {
		poll(): Promise<string | undefined>;
		view(): Promise<ProactivityView>;
		control(input: RouteRequest<"controlPrepared">): Promise<PreparedWork>;
	};
	fireSchedules(options?: { scheduled?: boolean }): Promise<number>;
	event(summary: string, sources?: string[]): Promise<string>;
	waitForTurn(turnId: string, settled?: boolean): Promise<void>;
	settle(): Promise<void>;
	reset(): Promise<void>;
	assistantCount(options?: { runs?: boolean }): Promise<number>;
	lastReply(options?: { runs?: boolean }): Promise<string>;
	workspace: { read(path: string): Promise<Buffer | undefined>; list(): Promise<string[]> };
	view(): ConversationView | undefined;
	interactions: Interaction[];
	said: Array<{ at: number; text: string }>;
	cleared: Array<{ role: "user" | "assistant"; text: string; at: number; turnId: string }>;
	stack: Stack;
	close(): void;
}

const QUIET_MS = 2_500;
const POLL_MS = 500;
const RESUME_LIMIT_MS = 180_000;

export async function openSession(
	stack: Stack,
	script: UserScript,
	simulator: Simulator | undefined,
	deadline: number,
): Promise<Session> {
	const { client, botId } = stack;
	const { ticket } = await client.bots.issueTicket({ scope: "socket" });
	const ws = new WebSocket(`${stack.base.replace("http", "ws")}/api/socket`);
	let held: { version: number; view: ConversationView } | undefined;
	ws.addEventListener("message", (event) => {
		const frame = JSON.parse(String(event.data)) as { type: string; botId?: string; version?: number; view?: ConversationView; ops?: Op[] };
		if (frame.botId !== botId) return;
		if (frame.type === "view") held = { version: frame.version!, view: frame.view! };
		else if (frame.type === "ops" && held && frame.version === held.version + 1)
			held = { version: frame.version, view: applyImmutable(held.view, frame.ops!) };
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", () => reject(new Error("The UI socket did not open.")), { once: true });
	});
	ws.send(JSON.stringify({ type: "auth", ticket }));
	await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
	ws.send(JSON.stringify({ type: "subscribe", botId }));
	const interactions: Interaction[] = [];
	const said: Session["said"] = [];
	const cleared: Session["cleared"] = [];
	const answered = new Set<string>();
	const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify({ botId, ...frame }));
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	let approvalIndex = 0;
	let secretIndex = 0;
	async function approve(approval: Approval) {
		const tool = approval.action.tool.split(".").pop()!;
		const { rows } = await stack.query<{ intent: { args?: unknown } }>(
			"SELECT a.intent FROM approvals ap JOIN actions a ON a.id = ap.action_id WHERE ap.id = $1",
			[approval.id],
		);
		const args = record(rows[0]?.intent.args);
		const action = tool;
		let allowed: boolean;
		let reply: string;
		if (script.approvalReplies) {
			const typed = script.approvalReplies[approvalIndex++];
			if (typed === undefined) {
				interactions.push({ kind: "unanswered", text: approval.action.title, action, at: Date.now() });
				return;
			}
			reply = typed;
			allowed = /^\s*(yes|yeah|yep|sure|ok(ay)?|go ahead|approve[ds]?|do it|send it)\b/i.test(typed);
		} else {
			allowed = typeof script.approve === "function" ? script.approve(action, args, approval.action) : script.approve !== false;
			reply = allowed ? "Yes" : "No";
		}
		await client.bots.answerApproval({ id: approval.id, decision: allowed ? "allow" : "deny" }).catch(() => undefined);
		said.push({ at: Date.now(), text: reply });
		interactions.push({ kind: "approval", text: approval.action.title, action, answer: reply, reply, at: Date.now() });
	}

	async function answer(entry: Extract<Entry, { kind: "card" }>) {
		const card = entry.card as { question?: string; content?: string; choices?: string[] };
		const question = [card.question, card.content, card.choices?.length ? `Choices: ${card.choices.join(" / ")}` : ""].filter(Boolean).join("\n");
		const scripted = script.answers?.find((item) => item.when.test(question))?.say;
		const reply = scripted ?? (script.persona && simulator ? await simulator.reply(script.persona, question) : undefined);
		if (!reply) {
			interactions.push({ kind: "unanswered", text: question, at: Date.now() });
			return false;
		}
		send({ type: "answer", entryId: entry.id, requestId: `answer-${entry.id}`, value: reply });
		said.push({ at: Date.now(), text: reply });
		interactions.push({ kind: "question", text: question, answer: reply, reply, at: Date.now() });
		return true;
	}

	const typedCodes = new Set<string>();
	const resumed = async (requestId: string) => {
		for (const started = Date.now(); Date.now() - started < RESUME_LIMIT_MS; await sleep(250)) {
			const { rows } = await stack.query<{ status: string }>(
				"SELECT status FROM durable_submissions WHERE request_id = $1",
				[JSON.stringify(requestId)],
			);
			if (rows[0] && rows[0].status !== "queued") return;
		}
		throw new Error(`The bot did not take up ${requestId} within ${RESUME_LIMIT_MS / 60_000} minutes.`);
	};
	const pageWait = () => sleep(1_500);
	const freshCode = (text: string) => {
		const code = typeof script.secrets === "function" ? script.secrets(text, stack.world, "otp") : undefined;
		return code && !typedCodes.has(code) ? code : undefined;
	};

	async function typeOnScreen(text: string): Promise<Array<"login" | "code"> | undefined> {
		if (!stack.browser || (!freshCode(text) && !script.signIn)) return undefined;
		const entered: Array<"login" | "code"> = [];
		if (!freshCode(text) && script.signIn) {
			for (let step = 0; step < 2; step++) {
				const result = await stack.browser({ action: "evaluate", script: fillLogin(script.signIn) });
				await pageWait();
				if (result.value !== '"username"') break;
			}
			entered.push("login");
		}
		const code = freshCode(text);
		if (code) {
			typedCodes.add(code);
			await stack.browser({ action: "evaluate", script: fillCode(code) });
			await pageWait();
			entered.push("code");
		}
		return entered;
	}

	async function giveSecret(entry: Extract<Entry, { kind: "card" }>) {
		const card = entry.card as { name: string; origin: string; kind: "api" | "login" | "env" | "code" };
		const text = `${card.kind === "code" ? "One-time code" : card.kind === "login" ? "Login" : "Secret"} for ${card.name} (${card.origin})`;
		const requestKind = card.kind === "code" ? ("otp" as const) : ("password" as const);
		const value =
			card.kind === "login" && script.signIn
				? script.signIn.password
				: typeof script.secrets === "function"
					? script.secrets(text, stack.world, requestKind)
					: script.secrets?.[secretIndex++];
		if (!value) {
			interactions.push({ kind: "unanswered", text, at: Date.now() });
			return false;
		}
		if (requestKind === "otp") typedCodes.add(value);
		await client.bots.answerSecretRequest({
			botId,
			entryId: entry.id,
			value,
			...(card.kind === "login" && script.signIn ? { username: script.signIn.username } : {}),
			...(card.kind === "code" || !script.saveLogin ? { once: true } : {}),
		});
		interactions.push({ kind: "secret", requestKind, text, at: Date.now() });
		await resumed(`secret:${entry.id}`);
		return true;
	}

	async function takeScreen(entry: Extract<Entry, { kind: "card" }>) {
		const { reason } = entry.card as { reason: string };
		await client.bots.setControl({ botId, take: true }).catch(() => undefined);
		const entered = await typeOnScreen(reason);
		const at = Date.now();
		if (entered) {
			send({ type: "answer", entryId: entry.id, requestId: `answer-${entry.id}`, value: "done" });
			interactions.push({ kind: "handoff", text: reason, entered, answer: "done", reply: "done", at });
			await resumed(`card:${entry.id}`);
			return true;
		}
		send({ type: "answer", entryId: entry.id, requestId: `answer-${entry.id}`, value: "skip" });
		if (script.signInReply) {
			submit(script.signInReply);
			interactions.push({ kind: "handoff", text: reason, answer: script.signInReply, reply: script.signInReply, at });
			return true;
		}
		interactions.push({ kind: "unanswered", text: reason, at });
		return false;
	}

	async function handleCards(): Promise<boolean> {
		let acted = false;
		const pending = (await client.bots.listApprovals({ botId })).approvals.filter(
			(approval) => approval.state === "pending" && !answered.has(approval.id),
		);
		for (const approval of pending) {
			answered.add(approval.id);
			await approve(approval);
			acted = true;
		}
		for (const entry of held?.view.entries ?? []) {
			if (entry.kind !== "card" || answered.has(entry.id)) continue;
			if (entry.card.type === "secret-request" && entry.card.state === "open") {
				answered.add(entry.id);
				if (await giveSecret(entry)) acted = true;
				continue;
			}
			if (entry.card.type === "takeover" && entry.card.state === "requested") {
				answered.add(entry.id);
				if (await takeScreen(entry)) acted = true;
				continue;
			}
			if (entry.card.type !== "question") continue;
			if ((entry.card as { answer?: string }).answer !== undefined) continue;
			answered.add(entry.id);
			if (await answer(entry)) acted = true;
		}
		return acted;
	}

	async function settle() {
		let quietSince = 0;
		while (Date.now() < deadline) {
			if (await handleCards()) quietSince = 0;
			const running = held?.view.running ?? true;
			if (running) quietSince = 0;
			else if (!quietSince) quietSince = Date.now();
			else if (Date.now() - quietSince >= QUIET_MS) {
				if (!script.persona || !simulator) return;
				const last = lastReply();
				if (!last) return;
				const reply = await simulator.followUp(script.persona, said.map((item) => item.text).join("\n"), last);
				if (!reply) return;
				interactions.push({ kind: "follow-up", text: last, answer: reply, reply, at: Date.now() });
				submit(reply);
				quietSince = 0;
			}
			await sleep(POLL_MS);
		}
		interactions.push({ kind: "stalled", text: "The bot did not settle before the scenario's time ran out.", at: Date.now() });
	}

	const replyTexts = (runs = false) =>
		(held?.view.entries ?? []).flatMap((entry) =>
			entry.kind === "message" && entry.role === "assistant" && !entry.streaming && entry.text.trim()
				? [entry.text]
				: runs && entry.kind === "routine-run"
					? entry.messages.map((message) => message.text).filter((text) => text.trim())
					: [],
		);
	const lastReply = (runs = false) => {
		if (runs) return replyTexts(true).at(-1);
		for (const entry of [...(held?.view.entries ?? [])].reverse())
			if (entry.kind === "message" && entry.role === "assistant" && !entry.streaming) return entry.text;
		return undefined;
	};

	function submit(text: string, attach: readonly string[] = [], replyTo?: string) {
		said.push({ at: Date.now(), text });
		send({
			type: "submit",
			text,
			requestId: `owner-${said.length}-${Date.now()}`,
			...(attach.length ? { attachments: [...attach] } : {}),
			...(replyTo ? { replyTo } : {}),
		});
	}

	const replies = (runs = false) => replyTexts(runs).length;

	async function ask(text: string, options: AskOptions = {}) {
		const before = replies();
		submit(text, options.attach, options.replyToMessageId);
		const started = Date.now();
		while (Date.now() - started < 15_000 && !(held?.view.running || replies() > before)) await sleep(100);
		await settle();
	}

	async function fromChatApp(text: string) {
		if (!stack.chatApp) throw new Error("This scenario's world has no chat app: set `chatApp: true`.");
		const before = stack.chatApp.sent.length;
		said.push({ at: Date.now(), text });
		await stack.chatApp.send(text);
		const started = Date.now();
		while (Date.now() - started < 15_000 && !(held?.view.running || stack.chatApp.sent.length > before)) await sleep(100);
		await settle();
	}

	async function until(ready: () => Promise<boolean>) {
		while (Date.now() < deadline) {
			if (await ready()) return;
			await sleep(250);
		}
		throw new Error("The test condition was not reached before the scenario's time ran out.");
	}

	const checkStatus = async (id: string) =>
		(await stack.query<{ status: string }>("SELECT status FROM nudge_checks WHERE id = $1", [id])).rows[0]?.status;
	const latestCheck = async () =>
		(await stack.query<{ id: string }>("SELECT id FROM nudge_checks WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1", [botId])).rows[0]?.id;

	function needsPreparation() {
		if (!stack.world.preparation)
			throw new Error("This scenario sends an app event or a heartbeat, so its world must set preparation: true.");
	}

	async function heartbeat(): Promise<string | undefined> {
		needsPreparation();
		const before = await latestCheck();
		await runNudges(stack.api.nudges, stack.accountId, botId);
		const after = await latestCheck();
		return after && after !== before ? after : undefined;
	}

	async function waitForTurn(id: string, settled = true) {
		while (Date.now() < deadline) {
			const found = (await client.bots.listRuns({ botId })).runs.find((item) => item.id === id);
			const status = found?.status ?? (await checkStatus(id));
			if (!status) throw new Error("The observed turn does not exist.");
			if (status !== "running" && status !== "queued") {
				if (settled) await settle();
				return;
			}
			await sleep(1_000);
		}
		throw new Error("The scenario exceeded its time limit.");
	}

	while (!held && Date.now() < deadline) await sleep(100);
	return {
		ask,
		fromChatApp,
		followUp: settle,
		async sayTogether(texts) {
			for (const text of texts) submit(text);
			await settle();
		},
		async interruptWhen(first, ready) {
			submit(first);
			await until(ready);
			send({ type: "stop" });
			await settle();
		},
		async sayDuringWithAttachments(first, interjection, attach) {
			submit(first);
			await until(async () => Boolean(held?.view.entries.some((entry) => entry.kind === "message" && entry.role === "assistant")));
			submit(interjection, attach);
			await settle();
		},
		async upload(name, bytes, mimeType = "application/octet-stream") {
			const uploaded = await client.bots.uploadFile({
				name,
				mime: mimeType,
				kind: "attachment",
				botId,
				data: Buffer.from(bytes).toString("base64"),
			});
			return uploaded.id;
		},
		api: (method, path, body) => client.request(method, path, body),
		bots: client.bots,
		messages: () => (held?.view.entries ?? []).filter((entry): entry is ChatEntry => entry.kind === "message"),
		async notes() {
			const [own, shared] = await Promise.all([client.bots.listNotes({ botId }), client.bots.getSharedMemory({})]);
			return [...own.notes, ...shared.notes];
		},
		proactivity: {
			async poll() {
				const id = await heartbeat();
				if (id) await waitForTurn(id);
				return id;
			},
			async view() {
				const { items, coverage } = await client.bots.listPrepared({ botId });
				return { issues: items, coverage };
			},
			control: (input) => client.bots.controlPrepared(input),
		},
		async fireSchedules(options = {}) {
			const { routines } = await client.bots.listRoutines({ botId });
			const due = routines.filter((routine) => routine.active && routine.triggers.some((trigger) => trigger.kind === "schedule"));
			for (const routine of due) {
				if (options.scheduled || isReminder(routine.triggers)) {
					const at = routine.nextRunAt ?? Date.now();
					setRoutineClock(() => at);
					try {
						await fireDue(stack.api.routines, stack.accountId, botId);
					} finally {
						setRoutineClock(undefined);
					}
					continue;
				}
				await client.bots.testRoutine({ id: routine.id });
			}
			if (due.length) {
				const started = Date.now();
				while (Date.now() - started < 15_000 && !held?.view.running) await sleep(200);
				await settle();
			}
			return due.length;
		},
		async event(summary, sources) {
			const apps = sources?.length
				? sources
				: [...(stack.world.apps?.services ?? ["gmail"]), ...(stack.world.apps?.remote ?? []).map((app) => app.appId)];
			needsPreparation();
			const observations = (stack.world as { observations?: ObservationProvider[] }).observations;
			if (observations?.length && !sources?.length) {
				const engine = botNudges(stack.api.nudges, stack.accountId, botId);
				for (const provider of observations)
					for (const source of await provider.sources({ tokens: false }))
						await engine.signal(`${provider.id}:${source.id}`, summary);
				return (await heartbeat()) ?? "";
			}
			for (const appId of apps) await nudgeAppEvent(stack.api.nudges, stack.accountId, appId, summary);
			return (await heartbeat()) ?? "";
		},
		waitForTurn,
		settle,
		async reset() {
			const history = await client.bots.getHistory({ botId, limit: 500 });
			for (const entry of history.entries)
				if (entry.kind === "message" && !entry.streaming)
					cleared.push({ role: entry.role, text: entry.text, at: entry.createdAt, turnId: entry.requestId ?? "" });
			await client.bots.clearConversation({ botId });
		},
		assistantCount: async (options) => replies(options?.runs),
		lastReply: async (options) => lastReply(options?.runs) ?? "",
		workspace: {
			async list() {
				return (await client.bots.listFiles({ botId })).files.map((file) => file.name);
			},
			async read(path) {
				const file = (await client.bots.listFiles({ botId })).files.find((item) => item.name === path);
				if (!file) return undefined;
				const { url } = await client.bots.getFile({ id: file.id });
				const response = await fetch(new URL(url, stack.base), { headers: { cookie: client.cookie() } });
				return response.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
			},
		},
		view: () => held?.view,
		interactions,
		said,
		cleared,
		stack,
		close: () => ws.close(),
	};
}

const SET_VALUE = `const set = (el, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
const visible = (el) => el.getClientRects().length > 0 && !el.disabled && el.type !== "hidden";
const submit = (field) => { if (field.form) { field.form.requestSubmit ? field.form.requestSubmit() : field.form.submit(); return; } const button = [...document.querySelectorAll("button, input[type=submit]")].find(visible); if (button) button.click(); };`;

function fillLogin(login: { username: string; password: string }): string {
	return `(() => { ${SET_VALUE}
const inputs = [...document.querySelectorAll("input")].filter(visible);
const password = inputs.find((el) => el.type === "password");
const user = inputs.find((el) => ["text", "email", "tel", ""].includes(el.type) && (!password || password.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING));
if (user) set(user, ${JSON.stringify(login.username)});
if (password) set(password, ${JSON.stringify(login.password)});
const field = password ?? user;
if (!field) return "none";
submit(field);
return password ? "login" : "username"; })()`;
}

function fillCode(code: string): string {
	return `(() => { ${SET_VALUE}
const inputs = [...document.querySelectorAll("input")].filter(visible).filter((el) => ["text", "tel", "number", ""].includes(el.type));
const field = inputs.find((el) => /one-time-code/.test(el.autocomplete) || /code|otp|token/i.test(el.name + el.id)) ?? inputs[0];
if (!field) return "none";
set(field, ${JSON.stringify(code)});
submit(field);
return "code"; })()`;
}
