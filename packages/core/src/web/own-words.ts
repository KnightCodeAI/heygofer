const MARK = "ownWords";

type TextPart = { type: "text"; text: string };
type OwnDetails = { [MARK]: { first: number; last: number } };
type Result = { readonly output?: readonly unknown[]; readonly details?: unknown };

const partOf = (text: string | undefined): TextPart[] => (text ? [{ type: "text", text }] : []);

function countsOf(details: unknown): { first: number; last: number } {
	const mark = (details as Partial<OwnDetails> | null | undefined)?.[MARK];
	return { first: mark?.first ?? 0, last: mark?.last ?? 0 };
}

export function withOwnWords<R extends Result>(result: R, words: { before?: string; after?: string }) {
	const before = partOf(words.before);
	const after = partOf(words.after);
	const { first, last } = countsOf(result.details);
	return {
		...result,
		output: [...before, ...((result.output ?? []) as NonNullable<R["output"]>[number][]), ...after],
		details: {
			...(result.details as object | undefined),
			[MARK]: { first: first + before.length, last: last + after.length },
		} as OwnDetails,
	};
}

export const ownWords = (text: string, isError = true) =>
	withOwnWords({ output: [] as TextPart[], ...(isError ? { isError } : {}) }, { before: text });

export type Refused = { said: string; about?: string };

export const refusedWith = ({ said, about }: Refused) =>
	about ? withOwnWords({ output: partOf(about), isError: true }, { before: said }) : ownWords(said);

export const brief = (named: string) => named.replace(/\s+/g, " ").trim().slice(0, 80);

export function splitOwnWords<R extends Result>(marked: R) {
	const parts = (marked.output ?? []) as NonNullable<R["output"]>[number][];
	const { first, last } = countsOf(marked.details);
	const { [MARK]: _mark, ...others } = (marked.details ?? {}) as Record<string, unknown>;
	const { details, ...rest } = marked;
	const textOf = (own: unknown[]) => own.map((part) => (part as TextPart).text).join("\n");
	return {
		result: (first + last === 0 && _mark === undefined
			? marked
			: { ...rest, ...(Object.keys(others).length ? { details: others } : {}) }) as R,
		before: textOf(parts.slice(0, first)),
		outside: parts.slice(first, parts.length - last),
		after: textOf(parts.slice(parts.length - last)),
	};
}
