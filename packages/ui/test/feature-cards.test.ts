import type { Card } from "@heygofer/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type CardActions, CardView } from "../src/features/chat/cards/CardView.tsx";

const noop = () => {};
const actions = new Proxy({} as CardActions, { get: () => noop });

describe("cards drawn by other features", () => {
	it("the chat finds the skill-draft card in features/skills/card.tsx", () => {
		const card: Card = {
			type: "skill-draft",
			draft: { name: "export-weekly-list", description: "Export this week's list", content: "1. Open the CRM." },
			state: "draft",
		};
		const html = renderToStaticMarkup(
			createElement(CardView, {
				entry: { kind: "card", id: "c1", createdAt: 0, card },
				actions,
				botName: () => "Ledger",
			}),
		);
		expect(html).toContain("export-weekly-list");
	});

	it("offers Undo on a settings card only when the card says which change it is", () => {
		const html = (change: { change?: number; undone?: boolean }) =>
			renderToStaticMarkup(
				createElement(CardView, {
					entry: {
						kind: "card",
						id: "c1",
						createdAt: 0,
						card: { type: "settings-change", field: "purpose", before: "a", after: "b", undone: false, ...change },
					},
					actions,
					botName: () => "Ledger",
				}),
			);
		expect([{ change: 0 }, {}, { change: 1, undone: true }].map((change) => html(change).includes(">Undo<"))).toEqual([
			true,
			false,
			false,
		]);
	});

	it("every reserved card.tsx is found, and each card type has one owner", () => {
		const files = import.meta.glob<{ cards: Record<string, unknown> }>("../src/features/*/card.tsx", { eager: true });
		const owners = Object.entries(files).flatMap(([file, module]) =>
			Object.keys(module.cards).map((type) => `${type} <- ${file.split("/").at(-2)}`),
		);
		expect(owners.sort()).toEqual(["page <- pages", "routine <- routines", "skill-draft <- skills"]);
	});
});
