import { ownWords } from "@heygofer/core/web";
import type { ScreenAction, ScreenRequest, ScreenResult } from "@heygofer/core/desktop";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, bool, lit, num, obj, opt, str, union } from "@knightcode/schema";

const ACTIONS_MAX = 20;

export function myScreenTools(
	screen: (input: Omit<ScreenRequest, "botId">) => Promise<ScreenResult>,
	keptOut: () => Promise<readonly string[]> = async () => [],
): ToolRegistration[] {
	const session = crypto.randomUUID();
	const look = async (actions: ScreenAction[]) => {
		const result = await screen({ session, actions, keptOut: [...(await keptOut())] });
		if (!result.ok && result.own) return ownWords(result.error);
		if (!result.ok) return { output: [{ type: "text" as const, text: result.error }], isError: true };
		return {
			output: [
				{
					type: "text" as const,
					text: `The owner's screen (${result.screen}), shown at ${result.shown}; give positions in these pixels.${result.tree ? `\nControls in the window in front:\n${result.tree}` : ""}`,
				},
				{ type: "image" as const, data: result.image, mimeType: "image/jpeg" },
			],
		};
	};
	return [
		defineTool({
			name: "my_screen",
			description:
				"See the owner's own computer screen (the main display) through the HeyGofer desktop app, on Windows, macOS or Linux (X11), with the named controls of the window in front and where they are when the system lists them. The owner is asked before the first use; it fails when their computer is offline.",
			deferred: true,
			parameters: obj({}),
			execute: () => look([]),
		}) as ToolRegistration,
		defineTool({
			name: "my_screen_act",
			description: `Act on the owner's own screen, then see it again: up to ${ACTIONS_MAX} steps in order. click (x, y in the last my_screen picture's pixels; button, double), type (text into what has focus), key (enter, tab, escape, backspace, delete, up, down, left, right, home, end, pageup, pagedown, space, f1-f12 or one letter or digit; modifiers ctrl, shift, alt, and cmd on a Mac), scroll (at x, y; amount: positive up, negative down), wait (ms). Look with my_screen first. Steps stop in front of a terminal, system settings or a security prompt, a password manager, a crypto wallet, the HeyGofer app or an app the owner keeps bots out of; in a web browser or a code editor you may only look and scroll. Ask the owner to do those.`,
			deferred: true,
			parameters: obj({
				actions: arr(
					obj({
						kind: union([lit("click"), lit("type"), lit("key"), lit("scroll"), lit("wait")]),
						x: opt(num()),
						y: opt(num()),
						button: opt(union([lit("left"), lit("right")])),
						double: opt(bool()),
						text: opt(str()),
						key: opt(str()),
						modifiers: opt(arr(union([lit("ctrl"), lit("shift"), lit("alt"), lit("cmd")]))),
						amount: opt(num()),
						ms: opt(num()),
					}),
				),
			}),
			execute: async ({ actions }) =>
				actions.length === 0 ? ownWords(`Give 1 to ${ACTIONS_MAX} steps.`) : look(actions as ScreenAction[]),
		}) as ToolRegistration,
	];
}
