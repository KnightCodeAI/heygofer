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
	const unreachable = [502, "The other service did not answer. Try again in a moment."];
	for (const error of [broke("ECONNREFUSED"), broke("UND_ERR_CONNECT_TIMEOUT"), AbortSignal.abort(new DOMException("timed out", "TimeoutError")).reason])
		expect(told(error)).toEqual(unreachable);
	expect(logged).toHaveBeenCalledTimes(3);
	logged.mockRestore();
	let url: unknown;
	try {
		new URL("not an address");
	} catch (error) {
		url = error;
	}
	expect(told(url)).toEqual([400, "That is not a web address."]);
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
