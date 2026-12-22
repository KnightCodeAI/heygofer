import { expect, it } from "vitest";
import { answerCardsAsText, answerCardText, answerChoices, parseAnswerCard } from "../src/answer-card.ts";
import { previewLine } from "../src/text.ts";

const items = {
	kind: "items",
	title: "Hotels near the venue",
	ranked: true,
	items: [
		{ title: "Riva", sub: "Old town", value: "€125", badge: "Top pick", url: "https://example.com/riva" },
		{ title: "Porto", value: "€98", url: "javascript:alert(1)" },
	],
	pick: { question: "Which should I book?" },
};
const compare = {
	kind: "compare",
	title: "Laptops",
	columns: [{ label: "Air", sub: "€1,199" }, { label: "Pro" }],
	rows: [{ label: "Weight", values: ["1.2 kg", "1.6 kg"], best: 0 }],
	winner: 0,
	verdict: "The Air, unless you edit video.",
};

it("reads an items card, keeping only https links, and offers its items as answers when it asks", () => {
	const card = parseAnswerCard(JSON.stringify(items))!;
	expect(card.kind).toBe("items");
	expect(card.kind === "items" && card.items.map((item) => item.url)).toEqual(["https://example.com/riva", undefined]);
	expect(answerChoices(card)).toEqual(["Riva", "Porto"]);
	expect(answerChoices({ ...card, pick: undefined } as never)).toEqual([]);
});

it("reads a comparison whose rows fit its columns, and refuses what is not a card", () => {
	const card = parseAnswerCard(JSON.stringify(compare))!;
	expect(card).toMatchObject({ kind: "compare", winner: 0 });
	expect(
		parseAnswerCard(JSON.stringify({ ...compare, rows: [{ label: "Weight", values: ["1.2 kg"] }] })),
	).toBeUndefined();
	expect(
		parseAnswerCard(JSON.stringify({ ...compare, rows: [{ label: "Weight", values: ["a", "b", "c"] }] })),
	).toBeUndefined();
	expect(parseAnswerCard("not json")).toBeUndefined();
	expect(parseAnswerCard(JSON.stringify({ kind: "map", title: "x" }))).toBeUndefined();
});

it("writes cards as text for a chat app, leaving other blocks as they are", () => {
	const reply = `Here you go.\n\n\`\`\`card\n${JSON.stringify(items)}\n\`\`\`\n\n\`\`\`card\n${JSON.stringify(compare)}\n\`\`\`\n\n\`\`\`card\nnot a card\n\`\`\``;
	const text = answerCardsAsText(reply);
	expect(text).toContain(
		"Hotels near the venue\n1. Riva (Top pick · Old town · €125) https://example.com/riva\n2. Porto (€98)\nWhich should I book?",
	);
	expect(text).toContain(
		"Laptops\nThe Air, unless you edit video.\n- Air (recommended): Weight: 1.2 kg (best)\n- Pro: Weight: 1.6 kg",
	);
	expect(text).toContain("```card\nnot a card\n```");
});

it("reads facts, schedule and draft cards, keeps only https sources, and writes each as text for chat apps", () => {
	const facts = parseAnswerCard(
		JSON.stringify({
			kind: "facts",
			title: "Your booking",
			facts: [
				{ label: "Hotel", value: "Casa Azul" },
				{ label: "Check-in", value: "Fri 3 pm" },
			],
			sources: [
				{ title: "Booking page", url: "https://example.com/b/1" },
				{ title: "Bad", url: "javascript:alert(1)" },
			],
			asOf: "1 Dec, 09:00",
		}),
	)!;
	expect(facts.sources).toEqual([{ title: "Booking page", url: "https://example.com/b/1" }]);
	expect(answerChoices(facts)).toEqual([]);
	expect(answerCardText(facts)).toBe(`Your booking
- Hotel: Casa Azul
- Check-in: Fri 3 pm
Sources: Booking page https://example.com/b/1
As of 1 Dec, 09:00`);
	const schedule = parseAnswerCard(
		JSON.stringify({
			kind: "schedule",
			title: "Friday",
			events: [
				{ time: "09:30", end: "10:00", title: "Standup", where: "Room 2" },
				{ time: "14:00", title: "Dentist" },
			],
			pick: { question: "Which can move?" },
		}),
	)!;
	expect(answerChoices(schedule)).toEqual(["09:30 Standup", "14:00 Dentist"]);
	expect(answerCardText(schedule)).toBe(`Friday
- 09:30–10:00 Standup (Room 2)
- 14:00 Dentist
Which can move?`);
	const draft = parseAnswerCard(
		JSON.stringify({
			kind: "draft",
			title: "Reply to Dana",
			to: "dana@example.com",
			subject: "Friday",
			body: "See you at 10.",
		}),
	)!;
	expect(answerChoices(draft)).toEqual(["Send it"]);
	expect(answerCardText(draft)).toBe(`Reply to Dana
To: dana@example.com
Subject: Friday

See you at 10.

Reply "send it" to send it as it is.`);
	expect(parseAnswerCard(JSON.stringify({ kind: "schedule", title: "Empty", events: [] }))).toBeUndefined();
	const fence = "`".repeat(3);
	const reply = [
		"Here it is:",
		"",
		`${fence}card`,
		JSON.stringify({ kind: "draft", title: "Email draft", body: "Friday works." }),
		fence,
	].join("\n");
	expect(previewLine(reply)).toMatch(/^Here it is: Email draft/);
	const card = '```card\n{"kind":"facts","title":"Book\\u0000ing","facts":[{"label":"When","value":"Fri"}]}\n```';
	expect(previewLine(card)).toContain("Booking");
});
