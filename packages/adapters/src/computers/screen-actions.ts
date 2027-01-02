import {
	botUserFor,
	type BrowserRequest,
	browserStepLabel,
	controlIn,
	desktopStepLabel,
	type BrowserResult,
	computerMeta,
	type DesktopRequest,
	type DesktopResult,
	originMatches,
	ownRefusal,
	parseComputerName,
	setComputerMeta,
	forgetSignIn,
	noteSignIn,
	signInNote,
	type SignIn,
} from "@heygofer/core/computers";
import { authenticatorCode, authenticatorKey, botVaultList, loginField, vaultReveal } from "@heygofer/core/vault";
import { brief } from "@heygofer/core/web";
import { appendAccountEvent } from "@heygofer/db";
import { loginSite } from "../providers/public-suffix/tldts/index.ts";
import { homeFetch } from "../desktop/local-models.ts";
import { type BotComputersConfig, holds, inAccount, screenBusy } from "../bots/computers.ts";

export async function computerLook(
	config: BotComputersConfig,
	computer: string,
	botId: string,
): Promise<BrowserResult | undefined> {
	const provider = config.provider(computer);
	if (!provider.browser || !(await holds(config, computer, botId))) return undefined;
	const { pointer: _pointer, ...result } = await provider.browser(computer, await botUserFor(botId), {
		action: "snapshot",
	});
	return result.error ? undefined : result;
}

export async function computerBrowser(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	request: BrowserRequest,
): Promise<BrowserResult> {
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return ownRefusal("The computer is not running for this bot.");
	if (!provider.browser) return ownRefusal("This computer has no browser.");
	if (request.action === "fill") return ownRefusal("Fill logins with fillLogin.");
	if (!READS_ONLY.has(request.action)) {
		const busy = await screenBusy(config, computer, botId);
		if (busy) return ownRefusal(busy);
	}
	if (request.action === "snapshot" && request.element !== undefined) {
		const { pointer: _pointer, ...read } = await provider.browser(computer, await botUserFor(botId), request);
		const { url, title, error, dialog, frames, also, element, snapshot, tabNote } = read;
		const found = element ?? controlIn(snapshot ?? "", request.element);
		return {
			...(url ? { url } : {}),
			...(title ? { title } : {}),
			...(dialog ? { dialog } : {}),
			...(error ? { error, ...(snapshot ? { snapshot } : {}) } : {}),
			...(tabNote ? { tabNote } : {}),
			...(frames ? { frames } : {}),
			...(also ? { also } : {}),
			...(found ? { element: { ref: request.element, ...found } } : {}),
		};
	}
	const routed =
		request.action === "navigate" && config.home
			? await homeFetch(config.home, parseComputerName(computer).accountId, request.url)
			: undefined;
	if (routed && !routed.ok) return { error: routed.error };
	stepped(config, computer, botId, browserStepLabel(request));
	const {
		pointer,
		typedPassword,
		own: _own,
		about: _about,
		...result
	} = await provider.browser(computer, await botUserFor(botId), request, routed);
	if (pointer && request.action === "act")
		await pointed(config, computer, botId, pointer.x, pointer.y, request.do.endsWith("click"));
	if (typedPassword && result.url) {
		const { accountId } = parseComputerName(computer);
		await inAccount(config, accountId, (sql) => noteSignIn(sql, accountId, botId, result.url!, "typed")).catch(
			(error: unknown) => console.error(`bot ${botId}: sign-in note`, error),
		);
	}
	return withSignInNote(config, computer, botId, result);
}

const signInSaid = new Map<string, { key: string; at: number }>();
const SIGN_IN_AGAIN_MS = 10 * 60_000;

async function withSignInNote(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	result: BrowserResult,
): Promise<BrowserResult> {
	const { signIn, ...rest } = result;
	if (!signIn || !result.url) return rest;
	let origin: string;
	try {
		origin = new URL(result.url).origin;
	} catch {
		return rest;
	}
	const key = `${origin} ${signIn}`;
	const said = signInSaid.get(`${computer} ${botId}`);
	const now = Date.now();
	if (said?.key === key && now - said.at < SIGN_IN_AGAIN_MS) return rest;
	signInSaid.set(`${computer} ${botId}`, { key, at: now });
	const items = await inAccount(config, parseComputerName(computer).accountId, (sql) => botVaultList(sql, botId)).catch(
		(error: unknown) => {
			console.error(`bot ${botId}: vault for a sign-in`, error);
			return [];
		},
	);
	return { ...rest, signInNote: signInNote(loginSite, signIn, result.url, items) };
}

const READS_ONLY: ReadonlySet<BrowserRequest["action"]> = new Set([
	"snapshot",
	"location",
	"tabs",
	"downloads",
	"point",
	"screenshot",
]);

export async function computerFillLogin(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	input: { ref: string; itemId: string; field: string },
): Promise<BrowserResult> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return ownRefusal("The computer is not running for this bot.");
	if (!provider.browser) return ownRefusal("This computer has no browser.");
	const botUser = await botUserFor(botId);
	const item = (await inAccount(config, accountId, (sql) => botVaultList(sql, botId))).find(
		(candidate) => candidate.id === input.itemId && candidate.kind === "login",
	);
	if (!item) return ownRefusal("No login with that id in the vault.");
	const busy = await screenBusy(config, computer, botId);
	if (busy) return ownRefusal(busy);
	const page = await provider.browser(computer, botUser, { action: "location" });
	if (!page.url || !originMatches(loginSite, page.url, item.origin, item.alsoOrigins ?? [])) {
		const here = (() => {
			try {
				return new URL(page.url ?? "").origin;
			} catch {
				return undefined;
			}
		})();
		const elsewhere = here?.startsWith("https:");
		return ownRefusal(
			`This page is not ${item.origin ?? "the login's site"}; the login was not filled.${
				elsewhere
					? ` If ${item.origin} signs in through the site this page is on (single sign-on), ask the owner to allow it with allow_login_site (login "${item.name}", site: this page's address); never fill it anywhere else.`
					: ""
			}`,
			elsewhere ? `This page's site: ${here}` : undefined,
		);
	}
	const revealed = await inAccount(config, accountId, (sql) =>
		vaultReveal(sql, config.kek, accountId, input.itemId, "fill"),
	);
	const value = loginField(revealed, input.field);
	if (value === undefined)
		return ownRefusal(`The login has no field "${brief(input.field)}". Its fields: ${(item.fields ?? []).join(", ")}.`);
	const key = authenticatorKey(value, input.field);
	const secret = key ? await authenticatorCode(key) : value;
	const {
		own: _own,
		about: _about,
		...result
	} = await provider.browser(computer, botUser, {
		action: "fill",
		ref: input.ref,
		secret,
	});
	if (result.error) return result;
	if (/pass/i.test(input.field))
		await inAccount(config, accountId, (sql) => noteSignIn(sql, accountId, botId, page.url!, "login")).catch(
			(error: unknown) => console.error(`bot ${botId}: sign-in note`, error),
		);
	return {
		...result,
		snapshot: key
			? `Filled the current one-time code from the ${input.field} of the vault item "${item.name}".`
			: `Filled the ${input.field} from the vault item "${item.name}".`,
	};
}

export async function computerSignOut(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	site: string,
): Promise<SignIn[] | { error: string }> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId)))
		return { error: "Open the bot's screen first: its computer has to be running to sign it out." };
	if (!provider.browser) return { error: "This computer has no browser." };
	const done = await provider.browser(computer, await botUserFor(botId), { action: "signOut", site });
	if (done.error) return { error: done.error };
	return inAccount(config, accountId, (sql) => forgetSignIn(sql, accountId, botId, site));
}

export async function computerDesktop(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	request: DesktopRequest,
): Promise<DesktopResult> {
	const { accountId } = parseComputerName(computer);
	const provider = config.provider(computer);
	if (!(await holds(config, computer, botId))) return ownRefusal("The computer is not running for this bot.");
	if (!provider.desktop) return ownRefusal("This computer has no desktop.");
	if (request.action !== "screenshot") {
		const busy = await screenBusy(config, computer, botId);
		if (busy) return ownRefusal(busy);
	}
	stepped(config, computer, botId, desktopStepLabel(request));
	const { own: _own, about: _about, ...result } = await provider.desktop(computer, await botUserFor(botId), request);
	const at = "x" in request ? request : request.action === "drag" ? request.points.at(-1) : undefined;
	if (at && !result.error)
		await pointed(config, computer, botId, at.x, at.y, request.action === "click" || request.action === "double_click");
	if (!result.image || (request.action === "screenshot" && request.always)) return result;
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(result.image.data));
	const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	const key = `screenshot:${botId}`;
	const unchanged = await inAccount(config, accountId, async (sql) => {
		if ((await computerMeta(sql, computer, key)) === hash) return true;
		await setComputerMeta(sql, accountId, computer, key, hash);
		return false;
	});
	return unchanged ? { unchanged: true } : result;
}

async function pointed(
	config: BotComputersConfig,
	computer: string,
	botId: string,
	x: number,
	y: number,
	click: boolean,
): Promise<void> {
	await appendAccountEvent(config.pool, parseComputerName(computer).accountId, {
		kind: "cursor",
		botId,
		x,
		y,
		click,
	}).catch(() => undefined);
}

function stepped(config: BotComputersConfig, computer: string, botId: string, label: string | undefined): void {
	if (!label) return;
	void appendAccountEvent(config.pool, parseComputerName(computer).accountId, {
		kind: "screen-step",
		botId,
		label,
	}).catch(() => undefined);
}
