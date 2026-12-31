import { browserOutput, outputText } from "@heygofer/core/computers";
import { expect, it } from "vitest";
import {
	type DevToolsEvents,
	NOT_ANSWERING,
	type On,
	pageRequest,
	type Send,
} from "../../apps/computer/bridge/page.ts";

function fakePage(options: { clickOpens?: { type: string; message: string }; leaveCheck?: boolean } = {}) {
	const listeners = new Map<string, ((params: unknown) => void)[]>();
	const page = {
		dialog: undefined as { type: string; message: string } | undefined,
		sent: [] as string[],
		answered: [] as unknown[],
		url: "https://shop.example/cart",
	};
	let release: () => void = () => {};
	const emit = <E extends keyof DevToolsEvents>(method: E, params: DevToolsEvents[E]) => {
		for (const listener of Array.from(listeners.get(method) ?? [])) listener(params);
	};
	const show = (dialog: { type: string; message: string }) => {
		page.dialog = dialog;
		emit("Page.javascriptDialogOpening", dialog);
	};
	const on: On = (method, handler) => {
		listeners.set(method, [...(listeners.get(method) ?? []), handler as (params: unknown) => void]);
		return () =>
			listeners.set(
				method,
				(listeners.get(method) ?? []).filter((item) => item !== handler),
			);
	};
	const send = (async (method: string, params: object = {}) => {
		const args = params as { expression?: string; type?: string; accept?: boolean; promptText?: string; url?: string };
		page.sent.push(method);
		switch (method) {
			case "Page.enable":
				return {};
			case "Page.handleJavaScriptDialog":
				if (!page.dialog) throw new Error("No dialog is showing");
				page.answered.push({ type: page.dialog.type, ...args });
				page.dialog = undefined;
				emit("Page.javascriptDialogClosed", { result: true, userInput: "" });
				release();
				return {};
			case "Page.navigate":
				if (options.leaveCheck) show({ type: "beforeunload", message: "" });
				if (!page.dialog) page.url = args.url!;
				return {};
			case "Page.getFrameTree":
				return { frameTree: { frame: { loaderId: "load-1" } } };
			case "DOM.getBoxModel":
				return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
			case "Input.dispatchMouseEvent":
				if (args.type === "mouseReleased" && options.clickOpens) show(options.clickOpens);
				return {};
			case "Runtime.evaluate":
				// The page's scripts wait while a dialog is open.
				if (page.dialog) await new Promise<void>((resolve) => (release = resolve));
				if (args.expression?.includes("location.href"))
					return { result: { value: JSON.stringify([page.url, "Shop"]) } };
				if (args.expression?.startsWith("document.readyState")) return { result: { value: true } };
				return { result: { value: JSON.stringify([0, 0, 0, 0, 1]) } };
			case "DOM.resolveNode":
				return { object: { objectId: "11" } };
			case "Runtime.callFunctionOn":
				return { result: { value: true } };
			default:
				return {};
		}
	}) as Send;
	const raiseUnseen = (dialog: { type: string; message: string }) => (page.dialog = dialog);
	return { page, send, on, raiseUnseen };
}

it("returns at once with the dialog a click opened, and the bot is told how to answer it", async () => {
	const { send, on } = fakePage({ clickOpens: { type: "confirm", message: "Remove the item from your cart?" } });
	const result = await pageRequest(send, on, "bot_a", { action: "act", ref: "11", do: "click" });
	expect(result).toMatchObject({ dialog: { type: "confirm", message: "Remove the item from your cart?" } });
	const shown = browserOutput(result);
	expect(shown.isError).toBe(true);
	expect(outputText(shown)).toContain('confirm dialog: "Remove the item from your cart?"');
	expect(outputText(shown)).toContain('do "accept"');
});

it("refuses other steps while a dialog is open, then answers it as the bot says", async () => {
	const { page, send, on } = fakePage({ clickOpens: { type: "prompt", message: "Name for the list?" } });
	await pageRequest(send, on, "bot_b", { action: "act", ref: "11", do: "click" });
	page.sent.length = 0;
	const blocked = await pageRequest(send, on, "bot_b", { action: "act", ref: "11", do: "type", text: "x" });
	expect(blocked).toMatchObject({ dialog: { type: "prompt" } });
	expect(page.sent).not.toContain("Input.insertText");
	expect(String((blocked as { error: string }).error)).toContain("text for the answer");
	const answered = await pageRequest(send, on, "bot_b", { action: "dialog", accept: true, text: "Groceries" });
	expect(page.answered).toEqual([{ type: "prompt", accept: true, promptText: "Groceries" }]);
	expect(answered).toEqual({ url: "https://shop.example/cart", title: "Shop" });
	expect(await pageRequest(send, on, "bot_b", { action: "dialog", accept: false })).toMatchObject({
		error: "No dialog is open on the page.",
	});
});

it("accepts a leave-this-page check the bot's own navigation raised, and lands on the new page", async () => {
	const { page, send, on } = fakePage({ leaveCheck: true });
	const result = await pageRequest(send, on, "bot_c", { action: "navigate", url: "https://shop.example/help" });
	expect(page.answered).toEqual([{ type: "beforeunload", accept: true }]);
	expect(result).not.toHaveProperty("dialog");
});

it("reports a page that stopped answering under a dialog nobody saw open, and still answers that dialog", async () => {
	const { page, send, on, raiseUnseen } = fakePage();
	await pageRequest(send, on, "bot_d", { action: "location" });
	raiseUnseen({ type: "alert", message: "Session expires in 1 minute" });
	const started = Date.now();
	const blocked = await pageRequest(send, on, "bot_d", { action: "act", ref: "11", do: "click" });
	expect(blocked).toEqual({ error: NOT_ANSWERING });
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(page.sent).not.toContain("Input.dispatchMouseEvent");
	expect(await pageRequest(send, on, "bot_d", { action: "dialog", accept: true })).toEqual({
		url: "https://shop.example/cart",
		title: "Shop",
	});
	expect(page.answered).toEqual([{ type: "alert", accept: true }]);
}, 15_000);
