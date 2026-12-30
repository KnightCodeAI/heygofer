import { expect, it } from "vitest";
import {
	askedTerms,
	mainPoint,
	noteMatcher,
	searchTerms,
	telling,
	tsqueryOf,
	wholeFirst,
} from "../src/memory/words.ts";

const note = (name: string, body: string) => ({ name, description: "", body });
const NOTES = [
	note("tv", "The TV in the den is a Samsung"),
	note("dentist", "Dr Okafor is the dentist, and the owner sees him on Tuesdays"),
	note("invoices", "Invoices go to billing@acme.example by the 5th"),
	note("cat", "The cat is called Miso and the vet is on Elm Street"),
	note("plants", "The plants are watered on Sundays"),
	note("牙医", "我的牙医是王医生，诊所在南京路"),
	note("trip", "Flight LH-441 leaves on 2026-03-14"),
	note("fonts", "Likes serif fonts and wants them in reports"),
];
const found = (query: string) => noteMatcher(NOTES)(telling(searchTerms(query))).map((match) => match.note.name);

it("matches notes on the words that say something, not on the ones every note has", () => {
	expect(found("What is the make of the TV?")).toEqual(["tv"]);
	expect(found("when do I see the dentist")).toEqual(["dentist"]);
	expect(found("ok, do it then")).toEqual([]);
	expect(found("What's the weather like? I want to know")).toEqual([]);
	expect(askedTerms("The Who").map((term) => term.word)).toEqual(["the", "who"]);
});

it("matches a word in its plural and other endings, and a short one only as itself", () => {
	expect(found("send the invoice")).toEqual(["invoices"]);
	expect(found("which plant is dying?")).toEqual(["plants"]);
	expect(found("do we have cats?")).toEqual(["cat"]);
	expect(found("which category is it?")).toEqual([]);
});

it("matches words written without spaces, addresses, dates and ids", () => {
	expect(found("牙医在哪里？")).toEqual(["牙医"]);
	expect(found("mail billing@acme.example again")).toEqual(["invoices"]);
	expect(found("anything on 2026-03-14?")).toEqual(["trip"]);
	expect(found("is LH-441 late?")).toEqual(["trip"]);
});

it("puts the note with the rarer word first", () => {
	const notes = [note("a", "Lisbon office"), note("b", "Lisbon office lease"), note("c", "Lisbon"), note("d", "lease")];
	expect(noteMatcher(notes)(searchTerms("Lisbon lease")).map((match) => match.note.name)).toEqual(["b", "d", "a", "c"]);
});

it("takes the last question of a long message, else its last sentence, and nothing of a short one", () => {
	const mail = "The quarterly report covers revenue in every region. ".repeat(10);
	expect(mainPoint("Where is the cat?")).toBeUndefined();
	expect(mainPoint(`${mail}\nWho is my dentist?\nThanks!`)).toBe("Who is my dentist?");
	expect(mainPoint(`${mail}\nRemind me to call the vet\n---`)).toBe("Remind me to call the vet");
	expect(mainPoint(`${mail}我的牙医是谁？谢谢。`)).toBe("我的牙医是谁？");
});

it("matches the plural of a word and not another word that starts alike", () => {
	const notes = [
		note("copy", "A copy of the lease"),
		note("cop", "A cop stopped by"),
		note("city", "Lives in the city"),
		note("part", "The part arrived"),
		note("address", "Her address changed"),
		note("news", "Reads the news"),
		note("new", "Has a new phone"),
	];
	const found = (query: string) => noteMatcher(notes)(searchTerms(query)).map((match) => match.note.name);
	expect(found("copies")).toEqual(["copy"]);
	expect(found("cities")).toEqual(["city"]);
	expect(found("parties")).toEqual([]);
	expect(found("addresses")).toEqual(["address"]);
	expect(found("news")).toEqual(["news"]);
	for (const query of ["invoice invoices", "case cases", "houses house"]) expect(searchTerms(query).length).toBe(1);
	expect(tsqueryOf(searchTerms("city")[0]!)).toBe("city | cities");
});

it("looks in messages for a word and its plural, not for another word that starts alike", () => {
	const looked = (query: string) => tsqueryOf(searchTerms(query)[0]!);
	expect(looked("Tim")).toBe("tim | tims");
	expect(looked("plan")).toBe("plan | plans");
	expect(looked("box")).toBe("box | boxes");
	expect(looked("John")).toBe("john | johns");
	expect(looked("invoices")).toBe("invoices:* | invoice");
	expect(looked("uses")).toBe("uses | use");
	expect(looked("APIs")).toBe("apis | api");
	expect(looked("menus")).toBe("menus:* | menu");
	expect(looked("wills")).toBe("wills:*");
	expect(looked("cans")).toBe("cans");
	expect(looked("441")).toBe("441 | 441s");
	expect(searchTerms("LH-441").map(tsqueryOf)).toContain("441 | -441 | 441s");
	expect(searchTerms("LH-441 441").map(tsqueryOf)).toContain("441 | -441 | 441s");
	expect(searchTerms("$12.99").map(tsqueryOf)).toContain("12");
	expect(searchTerms("invoice-2026-03.pdf").map(tsqueryOf)).toContain("03");
	expect(looked("passes")).toBe("passes:* | pass | passe");
	for (const word of ["API", "GPU", "taxi", "menu"]) expect(looked(word)).toBe(`${word} | ${word}s`.toLowerCase());
	for (const word of ["ly", "ty", "ha", "hi", "ui", "us", "wa", "doe", "thi", "thu", "you"])
		expect(looked(word)).toBe(word);
	expect(searchTerms("us uses").map((term) => term.word)).toEqual(["us", "uses"]);
});

it("keeps every word of the question beside common words and other forms of the same word", () => {
	const asked = (query: string) => askedTerms(query).map((term) => term.word);
	expect(asked("What does Jane Doe owe?")).toEqual(["jane", "doe", "owe"]);
	expect(asked("How many cans can we take?")).toEqual(["many", "cans", "take"]);
	expect(asked("to be or not to be")).toEqual(["to", "be", "or", "not"]);
	expect(searchTerms("Los Angeles loses; will it lose again?")[0]!.forms).toEqual(["los", "loses", "lose"]);
});

it("finds a note for a plural, not for another word that starts like its guessed singular", () => {
	const notes = [note("passes", "The boarding passes"), note("list", "The passenger list"), note("pass", "A bus pass")];
	expect(noteMatcher(notes)(searchTerms("passes")).map((match) => match.note.name)).toEqual(["passes", "pass"]);
});

it("finds a name or a word, not the notes with a common word that looks like its plural or singular", () => {
	const notes = [note("jane", "Jane Doe owes us 50"), note("vet", "The vet does calls"), note("rain", "It will rain")];
	const found = (query: string) => noteMatcher(notes)(askedTerms(query)).map((match) => match.note.name);
	expect(found("What does Jane Doe owe?")).toEqual(["jane"]);
	expect(found("Where are the wills?")).toEqual([]);
});

it("puts the parts of an address after the other words", () => {
	const asked = "Send the invoices to billing@acme.example and ops@acme.example for flight LH-441";
	const words = wholeFirst(askedTerms(asked)).map((term) => term.word);
	expect(words.slice(0, 6)).toEqual([
		"billing@acme.example",
		"ops@acme.example",
		"lh-441",
		"send",
		"invoices",
		"flight",
	]);
	expect(words).toContain("acme");
	expect(wholeFirst(askedTerms("planner@acme.example wants a plan")).map((term) => term.word)).toEqual([
		"planner@acme.example",
		"wants",
		"plan",
		"planner",
		"acme",
		"example",
	]);
});

it("finds an address, a date or an id written against text without spaces or before a Korean ending", () => {
	const first = (query: string) => searchTerms(query)[0]!.word;
	expect(first("发票寄到billing@acme.example吗")).toBe("billing@acme.example");
	expect(first("2026-03-14の便は何時？")).toBe("2026-03-14");
	expect(first("LH-441の出発時刻")).toBe("lh-441");
	const korean = wholeFirst(askedTerms("2026-03-14에 서울에서 부산으로 가는 열차")).map((term) => term.word);
	expect([korean[0], korean.slice(-3)]).toEqual(["2026-03-14", ["2026", "03", "14에"]]);
	expect(first("2026-03-14에 출발하는 비행기")).toBe("2026-03-14");
	expect(first("\u2709\uFE0F:billing@acme.example")).toBe("billing@acme.example");
	expect(first("\u2708\uFE0FLH-441")).toBe("lh-441");
	expect(first("4\uFE0F\u20E32\uFE0F\u20E3")).toBe("4\uFE0F\u20E32\uFE0F\u20E3");
	expect(first("भारत-पाकिस्तान मैच कब है")).toBe("भारत-पाकिस्तान");
	expect(first("https://acme.example/a_b-c")).toBe("acme.example/a_b-c");
});

it("keeps a word with an apostrophe letter or a combining mark whole", () => {
	for (const word of ["м\u02bcясо", "комп\u02bcютер", "ta\u02bclim", "x\u0331aat"])
		expect(searchTerms(word).map((term) => term.word)).toEqual([word]);
	expect(searchTerms("ジョン・スミス ｺｰﾋｰ").map((term) => term.word)).toContain("ｺｰﾋｰ");
});

it("keeps Japanese and Thai words whole", () => {
	expect(searchTerms("コーヒー").map((term) => term.word)).toEqual(["コーヒー"]);
	expect(searchTerms("น้ำ").map((term) => term.word)).toEqual(["น้ำ"]);
	expect(found("私の牙医")).toEqual(["牙医"]);
});

it("reads a very long message and thousands of notes quickly", () => {
	const words = Array.from({ length: 20_000 }, (_, index) => `w${index.toString(36)}`);
	const notes = Array.from({ length: 2_000 }, (_, index) =>
		note(`n${index}`, words.slice(index * 9, index * 9 + 40).join(" ")),
	);
	const started = performance.now();
	const matching = noteMatcher(notes);
	for (const message of ["a".repeat(100_000), "漢字".repeat(20_000), words.join(" ")]) matching(searchTerms(message));
	expect(performance.now() - started).toBeLessThan(5_000);
});
