import { asStored } from "@heygofer/protocol";
import {
	arr,
	bool,
	compile,
	lit,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
	unknown,
} from "@knightcode/schema";

const text = (max: number) => str({ minLength: 1, maxLength: max });
const sourceId = text(200);
const resource = text(1024);

export const SourceReadSchema = union([
	obj({ sourceId, ids: opt(arr(resource, { minItems: 1, maxItems: 10 })) }),
	obj({ sourceId, query: text(1000) }),
	obj({ sourceId, tool: text(300), args: opt(map(unknown())) }),
]);
export type SourceRead = Static<typeof SourceReadSchema>;

const reference = obj({ sourceId, id: resource, version: text(1000) });
const references = arr(reference, { minItems: 1, maxItems: 6 });

export const ProposalSchema = obj({
	action: lit("save"),
	matterKey: text(200),
	primary: obj({ sourceId, id: resource }),
	category: text(60),
	title: text(120),
	summary: text(600),
	benefit: text(600),
	delayCost: text(600),
	draft: str({
		minLength: 1,
		maxLength: 20_000,
		description: "Reusable result only. Put owner-only review notes in unknowns.",
	}),
	unknowns: arr(text(500), { maxItems: 8 }),
	sources: references,
	impact: oneOf(["low", "medium", "high"] as const),
	delivery: opt(oneOf(["private", "offer"] as const)),
	evidence: oneOf(["strong", "uncertain"] as const),
	deadline: nullable(str({ format: "date-time" })),
	nextCheck: nullable(str({ format: "date-time" })),
	materialChange: oneOf(["none", "deadline_advanced", "condition_changed", "new_option"] as const),
});
export type Proposal = Static<typeof ProposalSchema> & { delivery: "private" | "offer" };

export const UpdateSchema = union([
	ProposalSchema,
	obj({ action: lit("list") }),
	obj({ action: lit("read"), id: text(100) }),
	obj({ action: lit("resolve"), id: text(100), sources: references }),
]);
export type Update = Exclude<Static<typeof UpdateSchema>, { action: "save" }> | Proposal;

export type Evidence = Static<typeof reference>;

export const SnapshotSchema = obj({
	checkedAt: str({ format: "date-time" }),
	records: arr(
		obj({
			id: resource,
			version: text(1000),
			available: bool(),
			error: opt(lit("unavailable")),
			url: opt(str({ maxLength: 2048 })),
			data: map(unknown()),
		}),
		{ maxItems: 20 },
	),
	nextCursor: opt(text(2048)),
});
export type Snapshot = Static<typeof SnapshotSchema>;

const sourceRead = compile(SourceReadSchema);
const update = compile(UpdateSchema);
const snapshot = compile(SnapshotSchema);

const CONTROL = /\p{Cc}/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function parseSourceRead(raw: unknown): SourceRead {
	if (!sourceRead.check(raw)) {
		const input = (raw ?? {}) as Record<string, unknown>;
		if ([input.ids, input.query, input.tool].filter((value) => value !== undefined).length > 1)
			throw new Error("Use ids, query or tool, not more than one.");
		if (input.args !== undefined && input.tool === undefined) throw new Error("args belong to a tool read.");
		throw new Error("Use {sourceId}, {sourceId,ids}, {sourceId,query}, or {sourceId,tool,args?}.");
	}
	if ("ids" in raw && raw.ids?.some((id) => CONTROL.test(id))) throw new Error("A record id has control characters.");
	return raw;
}

export function parseUpdate(given: unknown): Update {
	const raw = asStored(given);
	if (!update.check(raw))
		throw new Error(
			`Invalid proactive_issue input: ${update
				.errors(raw)
				.slice(0, 3)
				.map((error) => `${error.path || "input"} ${error.message}`)
				.join("; ")}`,
		);
	if (raw.action === "list" || raw.action === "read") return raw;
	const sources = [
		...new Map(raw.sources.map((ref) => [JSON.stringify([ref.sourceId, ref.id, ref.version]), ref])).values(),
	];
	if (sources.some((ref) => CONTROL.test(ref.id))) throw new Error("A record id has control characters.");
	if (raw.action === "resolve") return { ...raw, sources };
	for (const value of [raw.deadline, raw.nextCheck])
		if (value !== null && !INSTANT.test(value))
			throw new Error("deadline and nextCheck are ISO instants with an offset.");
	const trim = (value: string) => value.trim();
	for (const field of ["matterKey", "category", "title", "summary", "benefit", "delayCost", "draft"] as const)
		if (!trim(raw[field])) throw new Error(`${field} is empty.`);
	return {
		...raw,
		delivery: raw.delivery ?? "offer",
		matterKey: trim(raw.matterKey),
		category: trim(raw.category),
		title: trim(raw.title),
		summary: trim(raw.summary),
		benefit: trim(raw.benefit),
		delayCost: trim(raw.delayCost),
		draft: trim(raw.draft),
		unknowns: raw.unknowns.map(trim).filter(Boolean),
		sources,
	};
}

export function parseSnapshot(raw: unknown): Snapshot | undefined {
	return snapshot.check(raw) && INSTANT.test(raw.checkedAt) ? raw : undefined;
}

export function sourceVersions(sources: readonly Evidence[]): string[][] {
	return sources
		.map(({ sourceId, id, version }) => [sourceId, id, version])
		.sort((left, right) => {
			const a = JSON.stringify(left);
			const b = JSON.stringify(right);
			return a < b ? -1 : a > b ? 1 : 0;
		});
}
