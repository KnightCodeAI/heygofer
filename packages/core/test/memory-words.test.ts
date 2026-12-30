import { expect, it } from "vitest";
import { askedTerms, mainPoint, matchingNotes, searchTerms, telling } from "../src/memory/words.ts";

const note = (name: string, body: string) => ({ name, description: "", body });
const NOTES = [
	note("tv", "The TV in the den is a Samsung"),
	note("dentist", "Dr Okafor is the dentist, and the owner sees him on Tuesdays"),
	note("invoices", "Invoices go to billing@acme.example by the 5th"),
	note("cat", "The cat is called Miso and the vet is on Elm Street"),
	note("plants", "The plants are watered on Sundays"),
	note("牙医", "我的牙医是王医生，诊所在南京路"),
	note("trip", "Flight LH-441 leaves on 2026-03-14"),
];
const found = (query: string) => matchingNotes(NOTES, telling(searchTerms(query))).map((match) => match.note.name);

it("matches notes on the words that say something, not on the ones every note has", () => {
	expect(found("What is the make of the TV?")).toEqual(["tv"]);
	expect(found("when do I see the dentist")).toEqual(["dentist"]);
	expect(found("ok, do it then")).toEqual([]);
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
	expect(matchingNotes(notes, searchTerms("Lisbon lease")).map((match) => match.note.name)).toEqual([
		"b",
		"d",
		"a",
		"c",
	]);
});

it("takes the last question of a long message, else its last sentence, and nothing of a short one", () => {
	const mail = "The quarterly report covers revenue in every region. ".repeat(10);
	expect(mainPoint("Where is the cat?")).toBeUndefined();
	expect(mainPoint(`${mail}\nWho is my dentist?\nThanks!`)).toBe("Who is my dentist?");
	expect(mainPoint(`${mail}\nRemind me to call the vet\n---`)).toBe("Remind me to call the vet");
	expect(mainPoint(`${mail}我的牙医是谁？谢谢。`)).toBe("我的牙医是谁？");
});
