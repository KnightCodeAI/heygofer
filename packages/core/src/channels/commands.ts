export type ChannelCommand = "stop" | "status" | "pause" | "resume" | "usage" | "memory" | "help";

export const PRIVATE_COMMANDS: readonly ChannelCommand[] = ["usage", "memory"];

const YES =
	/^(yes|y|yep|yeah|allow|approve|approved|ok|okay|go ahead|do it|sí|si|sim|claro|adelante|vai|oui|vas-y|allez-y|ja|jawohl|klar|sì|vai pure|да|نعم|はい|ええ|네|예|是|好|可以)$/u;
const NO = /^(no|n|nope|deny|decline|don't|dont|not now|stop|não|nao|non|nein|нет|لا|いいえ|아니요|아니|不|不要)$/u;

const answerWord = (text: string) =>
	text
		.normalize("NFC")
		.trim()
		.toLowerCase()
		.replace(/[.!。！\s]+$/u, "");

export const isOnlyNo = (text: string) => NO.test(answerWord(text));

export function approvalReply(text: string): "allow" | "deny" | undefined {
	const message = text.normalize("NFC").trim().toLowerCase();
	const word = answerWord(text);
	if (YES.test(word)) return "allow";
	if (NO.test(word)) return "deny";
	const first = /^([^\s,،、，]+)\s*[,،、，]/u.exec(message)?.[1];
	if (first && NO.test(first)) return "deny";
	return undefined;
}

export function channelCommand(text: string): ChannelCommand | undefined {
	const match = /^\/(stop|status|pause|resume|usage|memory|help)(?:@[\w.-]+)?$/i.exec(text.trim());
	return match ? (match[1]!.toLowerCase() as ChannelCommand) : undefined;
}

export const COMMANDS_HELP =
	"Commands: /status says what the bot is doing and what waits for you; /stop stops its work now; /pause stops it and starts nothing new until /resume; /usage says what its model use cost this month; /memory lists what it remembers. Anything else goes to the bot.";

export const PRIVATE_IN_ROOM = "That is only answered in a direct chat with the bot, not in a room others read.";

const dollars = (value: number) => `$${value.toFixed(value > 0 && value < 0.1 ? 3 : 2)}`;
const tokens = (count: number) =>
	count >= 1_000_000
		? `${(count / 1_000_000).toFixed(1)}M`
		: count >= 1_000
			? `${Math.round(count / 1_000)}k`
			: String(count);

export function usageText(input: {
	name: string;
	month: string;
	runs: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	where: string;
}): string {
	if (input.runs + input.inputTokens + input.outputTokens + input.costUsd === 0)
		return `${input.name} has not used a model in ${input.month}.`;
	return [
		`${input.name} in ${input.month}: ${input.runs === 1 ? "1 run" : `${input.runs} runs`}, ${tokens(input.inputTokens)} tokens read, ${tokens(input.outputTokens)} written, ${dollars(input.costUsd)} at your providers' prices.`,
		`Details: ${input.where}`,
	].join("\n");
}

const NOTES_SHOWN = 10;

export function memoryText(input: {
	name: string;
	notes: readonly { name: string; description: string }[];
	waiting: number;
	where: string;
}): string {
	const lines =
		input.notes.length === 0
			? [`${input.name} remembers nothing yet.`]
			: [
					`${input.name} remembers (${input.notes.length}):`,
					...input.notes.slice(0, NOTES_SHOWN).map((note) => `- ${note.name}: ${note.description}`),
					...(input.notes.length > NOTES_SHOWN ? [`…and ${input.notes.length - NOTES_SHOWN} more`] : []),
				];
	if (input.waiting > 0)
		lines.push(
			`${input.waiting === 1 ? "1 note waits" : `${input.waiting} notes wait`} for your OK (written after reading outside text).`,
		);
	lines.push(`Change or forget them in the bot's Memory: ${input.where}`);
	return lines.join("\n");
}

const OPEN_WORK_SHOWN = 5;

export function statusText(input: {
	name: string;
	working: boolean;
	paused?: boolean;
	waiting: number;
	openWork: readonly string[];
	where: string;
}): string {
	const lines = [`${input.name} is ${input.paused ? "paused" : input.working ? "working" : "idle"}.`];
	if (input.waiting > 0)
		lines.push(
			`${input.waiting === 1 ? "1 card waits" : `${input.waiting} cards wait`} for you in HeyGofer: ${input.where}`,
		);
	if (input.openWork.length > 0) {
		lines.push("Open work:");
		lines.push(...input.openWork.slice(0, OPEN_WORK_SHOWN).map((item) => `- ${item}`));
		const more = input.openWork.length - OPEN_WORK_SHOWN;
		if (more > 0) lines.push(`…and ${more} more`);
	}
	return lines.join("\n");
}
