import {
	botUserFor,
	type CapabilityUrl,
	computerMeta,
	computerName,
	computerState,
	InputRecorder,
	isScreenModule,
	issueScreenToken,
	parseComputerName,
	type ScreenGrant,
	type ScreenMode,
	screenFailure,
	screenPage,
	verifyScreenToken,
	ViewOnlyFilter,
	type VncChannel,
} from "@heygofer/core/computers";
import { liveSessions } from "@heygofer/core/auth";
import type { Fanout } from "@heygofer/db";
import {
	acquireComputer,
	type BotComputersConfig,
	computerClock,
	CONTROL_CHECK_IN_MS,
	controlCheckIn,
	computerTopic,
	heartbeatHold,
	releaseHold,
} from "./computers.ts";
import type { TeachEvent } from "@heygofer/core/skills";
import { captureTeachingSteps, recordTeachingSteps, teachingSessionOf } from "./teaching.ts";

export interface ScreensConfig {
	computers: BotComputersConfig;
	secret: string;
	origin: string;
	fanout: Pick<Fanout, "subscribe" | "onReconnect">;
}

export interface ScreenClient {
	send(data: Uint8Array): void;
	close(code: number, reason: string): void;
}

export interface ScreenSession {
	message(data: string | Uint8Array): Promise<void> | void;
	closed(): void;
}

export type ScreenOpening =
	| { status: number; reason: string }
	| { sessionId: string; attach(client: ScreenClient): ScreenSession; release(): void };

export interface Screens {
	issue(computer: string, botId: string, mode: ScreenMode, sessionId: string): Promise<CapabilityUrl>;
	check(token: string): Promise<{ grant: ScreenGrant; computer: string } | undefined>;
	page(token: string, url: URL): Promise<Response>;
	asset(token: string, path: string): Promise<Response>;
	open(token: string): Promise<ScreenOpening>;
}

const RENEW_MS = 5 * 60_000;

export function createScreens(config: ScreensConfig): Screens {
	const { computers } = config;
	const modules = new Map<string, { body: ArrayBuffer; type: string }>();
	const check: Screens["check"] = async (token) => {
		const grant = await verifyScreenToken(config.secret, token, computerClock(computers));
		if (!grant) return undefined;
		const computer = grant.computer ?? computerName(grant.accountId);
		return (await revoked(computers, grant, computer)) ? undefined : { grant, computer };
	};
	return {
		check,
		issue: async (computer, botId, mode, sessionId) => {
			const { accountId, botId: privateBot } = parseComputerName(computer);
			if (privateBot && botId !== privateBot) throw new Error("This computer belongs to another bot.");
			const { token, grant } = await issueScreenToken(
				config.secret,
				{ accountId, botId, mode, sessionId, ...(privateBot ? { computer } : {}) },
				computerClock(computers),
			);
			await computers.database.account(accountId, (sql) =>
				sql.query("INSERT INTO computer_screens (nonce, account_id, computer, bot_id) VALUES ($1, $2, $3, $4)", [
					grant.nonce,
					accountId,
					computer,
					botId,
				]),
			);
			return { url: `${config.origin}/api/computer/screen/${token}`, expiresAt: grant.expiresAt };
		},
		page: async (token, url) => {
			const checked = await check(token);
			if (!checked) return screenFailure("expired");
			const { grant, computer } = checked;
			let holdId: string | undefined;
			try {
				const held = await acquireComputer(computers, computer, grant.botId, holdKind(grant.mode));
				if ("refused" in held) return screenFailure(held.refused);
				holdId = held.holdId;
				return screenPage(url, grant.mode);
			} catch (error) {
				console.error("computer screen startup", error);
				return screenFailure("unavailable");
			} finally {
				if (holdId) await releaseHold(computers, computer, holdId);
			}
		},
		asset: async (token, path) => {
			const checked = await check(token);
			if (!checked) return screenFailure("expired");
			if (!isScreenModule(path)) return new Response("not found", { status: 404 });
			const { computer } = checked;
			const { accountId } = parseComputerName(computer);
			if ((await computers.database.account(accountId, (sql) => computerState(sql, computer))) !== "running")
				return new Response("computer asleep", { status: 409 });
			const provider = computers.provider(computer);
			if (!provider.screenModule) return new Response("no screen modules", { status: 501 });
			let module = modules.get(path);
			if (!module) {
				module = await provider.screenModule(computer, path);
				if (!module) return new Response("not found", { status: 404 });
				modules.set(path, module);
			}
			return new Response(module.body, {
				headers: {
					"content-type": module.type,
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
					"x-content-type-options": "nosniff",
				},
			});
		},
		open: (token) => openScreen(config, check, token),
	};
}

const holdKind = (mode: ScreenMode) => (mode === "control" ? "control" : "viewer");

async function revoked(computers: BotComputersConfig, grant: ScreenGrant, computer: string): Promise<boolean> {
	return computers.database.system("screen still allowed", async (sql) => {
		const { rows } = await sql.query(
			"SELECT 1 FROM computer_screens WHERE nonce = $1 AND computer = $2 AND account_id = $3 AND NOT revoked",
			[grant.nonce, computer, grant.accountId],
		);
		return rows.length === 0 || (await liveSessions(sql, [grant.sessionId])).get(grant.sessionId) !== grant.accountId;
	});
}

async function openScreen(config: ScreensConfig, check: Screens["check"], token: string): Promise<ScreenOpening> {
	const { computers } = config;
	const checked = await check(token);
	if (!checked) return { status: 403, reason: "expired" };
	const { grant, computer } = checked;
	const provider = computers.provider(computer);
	if (!provider.vnc) return { status: 501, reason: "no screen" };
	const kind = holdKind(grant.mode);
	const held = await acquireComputer(computers, computer, grant.botId, kind);
	if ("refused" in held) return { status: 409, reason: held.refused };
	const vnc = await provider.vnc(computer, await botUserFor(grant.botId)).catch(async (error: unknown) => {
		await releaseHold(computers, computer, held.holdId);
		throw error;
	});
	if (!vnc) {
		await releaseHold(computers, computer, held.holdId);
		return { status: 502, reason: "screen unavailable" };
	}
	let taken = false;
	const release = () => {
		if (taken) return;
		taken = true;
		vnc.close();
		void releaseHold(computers, computer, held.holdId).catch((error: unknown) =>
			console.error("computer screen hold", error),
		);
	};
	try {
		const { accountId } = parseComputerName(computer);
		const controllers = JSON.parse(
			(await computers.database.account(accountId, (sql) => computerMeta(sql, computer, "controllers"))) ?? "{}",
		) as Record<string, string>;
		const controlled = controllers[grant.botId] === "user";
		return {
			sessionId: grant.sessionId,
			attach: (client) => {
				if (taken) throw new Error("This screen was let go.");
				taken = true;
				return attachScreen(config, grant, computer, held.holdId, vnc, client, controlled);
			},
			release,
		};
	} catch (error) {
		release();
		throw error;
	}
}

function attachScreen(
	config: ScreensConfig,
	grant: ScreenGrant,
	computer: string,
	firstHold: string,
	vnc: VncChannel,
	client: ScreenClient,
	controlledAtOpen = false,
): ScreenSession {
	const { computers } = config;
	const { accountId } = parseComputerName(computer);
	const kind = holdKind(grant.mode);
	const filter = grant.mode === "view" ? new ViewOnlyFilter() : undefined;
	let controlled = controlledAtOpen;
	let holdId: string | undefined = firstHold;
	let visible = true;
	let closed = false;
	const recorder = new InputRecorder();
	let typed = "";
	let teachingSession: string | undefined;
	let checked = false;
	const early: { events: TeachEvent[]; typing: string }[] = [];
	const shown: { sessionId: string; events: TeachEvent[]; typing: string }[] = [];
	let writing = false;
	let captures = Promise.resolve();
	const writeShown = () => {
		const sessionId = shown[0]?.sessionId;
		if (writing || !sessionId) return;
		writing = true;
		const take = () => (shown[0]?.sessionId === sessionId ? shown.shift() : undefined);
		const recorded = recordTeachingSteps(computers, computer, grant.botId, sessionId, take);
		captures = captures
			.then(() => recorded.catch((): number[] => []))
			.then((indices) => captureTeachingSteps(computers, computer, grant.botId, sessionId, indices))
			.catch((error: unknown) => console.error("teaching capture", error));
		void recorded
			.catch((error: unknown) => console.error("teaching step", error))
			.finally(() => {
				writing = false;
				writeShown();
			});
	};
	let reports = Promise.resolve();
	const report = (work: () => Promise<void> | void) => {
		reports = reports.then(work).catch((error: unknown) => console.error("computer screen hold", error));
		return reports;
	};
	const close = () => {
		if (closed) return;
		closed = true;
		unsubscribe();
		stopReconnects();
		clearInterval(renewal);
		clearInterval(checkIns);
		vnc.close();
		client.close(1000, "screen closed");
		report(() => (holdId ? releaseHold(computers, computer, holdId) : undefined));
	};
	const recheck = async () => {
		if (closed) return;
		const running = await computers.database.account(
			accountId,
			async (sql) => (await computerState(sql, computer)) === "running",
		);
		if (!running || (await revoked(computers, grant, computer))) return close();
		const controllers = JSON.parse(
			(await computers.database.account(accountId, (sql) => computerMeta(sql, computer, "controllers"))) ?? "{}",
		) as Record<string, string>;
		controlled = controllers[grant.botId] === "user";
		teachingSession = await teachingSessionOf(computers, computer, grant.botId);
		if (checked) return;
		checked = true;
		const sessionId = teachingSession;
		if (sessionId) shown.push(...early.map((batch) => ({ sessionId, ...batch })));
		early.length = 0;
		writeShown();
	};
	const seen = async (shown: boolean) => {
		if (closed) return;
		visible = shown;
		if (!shown) {
			if (holdId && kind === "viewer" && !controlled) {
				const id = holdId;
				holdId = undefined;
				await releaseHold(computers, computer, id);
			}
			return;
		}
		if (holdId && (await heartbeatHold(computers, computer, holdId))) return;
		const again = await acquireComputer(computers, computer, grant.botId, kind);
		if (!("holdId" in again)) return close();
		if (closed) return releaseHold(computers, computer, again.holdId);
		holdId = again.holdId;
	};
	const unsubscribe = config.fanout.subscribe(computerTopic(computer), () => report(recheck));
	const stopReconnects = config.fanout.onReconnect(() => report(recheck));
	const renewal = setInterval(
		() =>
			report(async () => {
				if (visible && holdId) await heartbeatHold(computers, computer, holdId);
			}),
		RENEW_MS,
	);
	const checkIn = () =>
		report(async () => {
			if (visible && controlled) await controlCheckIn(computers, computer, grant.botId);
		});
	const checkIns = setInterval(checkIn, CONTROL_CHECK_IN_MS);
	report(recheck);
	vnc.onMessage((data) => {
		if (!closed) client.send(data);
	});
	vnc.onClose(close);
	return {
		message: (data) => {
			if (closed) return;
			// Text frames are the page's visibility reports (noVNC sends only binary ones), never input for the computer.
			if (typeof data === "string") {
				if (data !== "visible" && data !== "hidden") return;
				const reported = report(() => seen(data === "visible"));
				if (data === "visible") checkIn();
				return reported;
			}
			const allowed = filter ? filter.feed(data, controlled) : data;
			if (allowed === undefined) return close();
			if (allowed.length === 0) return;
			const events = recorder.feed(allowed);
			if (events.length > 0 || recorder.typing !== typed) {
				const batch = { events, typing: (typed = recorder.typing) };
				const sessionId = teachingSession;
				if (!checked) early.push(batch);
				else if (sessionId) {
					shown.push({ sessionId, ...batch });
					writeShown();
				}
			}
			vnc.send(allowed);
		},
		closed: close,
	};
}
