import { McpAuthRequiredError, McpConnectionClosedError } from "@knightcode/mcp";
import { McpOAuthAuthorizationRequiredError, OAuthRegistrationError } from "@knightcode/mcp/oauth";
import { Unreadable } from "../vault/envelope.ts";

export class SignInNeeded extends Error {
	constructor() {
		super("This server needs a sign-in.");
		this.name = "SignInNeeded";
	}
}

export const refusedSignIn = (error: unknown): boolean =>
	error instanceof SignInNeeded ||
	error instanceof McpAuthRequiredError ||
	error instanceof McpOAuthAuthorizationRequiredError;

function causes(error: unknown): unknown[] {
	const chain = [];
	for (let at = error; at && chain.length < 5; at = at instanceof Error ? at.cause : undefined) chain.push(at);
	return chain;
}

export const fromDatabase = (error: unknown): boolean =>
	causes(error).some(
		(at) =>
			at instanceof Error &&
			(at.name === "DatabaseUnavailable" ||
				(at as { severity?: unknown }).severity ||
				at.message.startsWith("MCP response stream failed: the database did not answer")),
	);

const OURS = [TypeError, RangeError, ReferenceError, Unreadable];
const cutOff = (error: unknown): boolean =>
	(error instanceof TypeError && /^(fetch failed|terminated)$/.test(error.message)) ||
	error instanceof McpConnectionClosedError ||
	(error instanceof Error && error.message.startsWith("MCP response stream failed"));
const invalidAddress = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ERR_INVALID_URL";

export const failedOnOurSide = (error: unknown): boolean =>
	fromDatabase(error) ||
	causes(error).some((at) => OURS.some((kind) => at instanceof kind) && !cutOff(at) && !invalidAddress(at));

export function logOurFailure(where: string, error: unknown): void {
	const trace = causes(error).flatMap((at) =>
		at instanceof Error
			? [
					at.name,
					...(at.stack ?? "")
						.split("\n")
						.slice(at.message.split("\n").length)
						.filter((line) => /^\s+at /.test(line)),
				]
			: [],
	);
	console.error(`${where} failed on our side: ${trace.join("\n")}`);
}

export function toldFailure(where: string, error: unknown): string {
	if (!failedOnOurSide(error)) return error instanceof Error ? error.message : String(error);
	logOurFailure(where, error);
	return "Something failed on our side, so there is no answer. Try again later.";
}

export function describeFailure(error: unknown, where = "app server"): string {
	if (refusedSignIn(error)) return "The server refused the sign-in. Check the token, or sign in again.";
	const says = (pattern: RegExp) =>
		causes(error).some((at) => pattern.test(at instanceof Error ? at.message : String(at)));
	if (says(/private address/)) return "That address is private; servers must be reachable from the internet.";
	if (says(/does not resolve|could not resolve/)) return "That address does not exist.";
	if (says(/timed? ?out/i)) return "The server did not answer in time.";
	if (
		says(/does not support dynamic client registration/) ||
		(error instanceof OAuthRegistrationError && error.status >= 400 && error.status < 500 && error.status !== 429)
	)
		return "This server does not register apps by itself. Add a client ID from its developer settings.";
	if (error instanceof SyntaxError) return "The server's answer was not MCP. Check the address.";
	if (invalidAddress(error)) return "The server gave an address that is not valid.";
	if (cutOff(error)) return "The server could not be reached, or it cut the connection.";
	if (failedOnOurSide(error)) {
		logOurFailure(where, error);
		return causes(error).some((at) => at instanceof Unreadable)
			? "The saved sign-in for this server can no longer be read. Enter it again."
			: "Something failed on our side while talking to the server. Try again.";
	}
	return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}
