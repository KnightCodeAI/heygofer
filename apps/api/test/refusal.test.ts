import { asSystem, DatabaseUnavailable } from "@heygofer/db";
import { describeFailure } from "@heygofer/core/connectors";
import { Unreadable } from "@heygofer/core/vault";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { HttpError } from "../src/routes/index.ts";
import { refusal, refusing } from "../src/routes/refusal.ts";

const broke = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code} 10.0.0.7:5432`), { code }) });

it("passes on what a person can act on, says plainly that a service did not answer, and keeps server errors to the log", () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
	const told = (error: unknown) => {
		const said = refusal(error, "connector");
		return said instanceof HttpError ? [said.status, said.message] : "failed";
	};
	expect(told(new Error("Enter the token."))).toEqual([400, "Enter the token."]);
	expect(told(new HttpError(404, "not_found", "no app"))).toEqual([404, "no app"]);
	for (const code of ["ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"])
		expect(told(broke(code))).toEqual([502, "The other service could not be reached. Try again in a moment."]);
	for (const error of [broke("UND_ERR_SOCKET"), broke("ECONNRESET"), AbortSignal.abort(new DOMException("timed out", "TimeoutError")).reason])
		expect(told(error)).toEqual([502, "The other service stopped answering. Check whether it worked before you try again."]);
	expect(logged).toHaveBeenCalledTimes(5);
	expect(told(new Error("The server refused.", { cause: new Error("401") }))).toEqual([400, "The server refused."]);
	expect(logged).toHaveBeenCalledTimes(6);
	logged.mockRestore();
	let url: unknown;
	try {
		new URL("not an address");
	} catch (error) {
		url = error;
	}
	expect(told(url)).toEqual([400, "That is not a web address."]);
	expect(describeFailure(url)).not.toContain("URL");
	expect(told(new Error("The server could not be reached.", { cause: url }))).toEqual([400, "The server could not be reached."]);
	expect(told(new DOMException("The operation failed for an operation-specific reason", "OperationError"))).toBe("failed");
	const unreadable = new Unreadable(new Error("not a sealed value"));
	expect(told(unreadable)).toBe("failed");
	expect(told(new Error("The app was not connected.", { cause: unreadable }))).toBe("failed");
	const database = Object.assign(new Error('duplicate key value violates unique constraint "connections_pkey"'), { severity: "ERROR", code: "23505" });
	expect(told(database)).toBe("failed");
	expect(told(new Error("The app was not saved.", { cause: database }))).toBe("failed");
	expect(told(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe("failed");
});

it("answers with the status its caller gives, also for work that throws before it returns a promise", async () => {
	const work = () => {
		throw new Error("The key was refused.");
	};
	await expect(refusing("voice_failed", work, 502)).rejects.toMatchObject({ status: 502, code: "voice_failed", message: "The key was refused." });
});

it("keeps a database that does not answer out of what a person reads", async () => {
	const closed = new pg.Pool({ connectionString: "postgres://nobody@127.0.0.1:1/none", connectionTimeoutMillis: 2_000 });
	const failed = await asSystem(closed, "refusal test", (client) => client.query("SELECT 1")).catch((error: unknown) => error);
	expect(failed).toBeInstanceOf(DatabaseUnavailable);
	expect(refusal(failed, "connector")).toBe(failed);
	const busy = { connect: () => Promise.reject(new Error("timeout exceeded when trying to connect")) } as unknown as pg.Pool;
	const waited = await asSystem(busy, "refusal test", async () => undefined).catch((error: unknown) => error);
	expect(refusal(waited, "connector")).toBe(waited);
	await closed.end();
});
