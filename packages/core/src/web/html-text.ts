const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
		const lower = entity.toLowerCase();
		if (Object.hasOwn(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]!;
		const code = lower.startsWith("#x")
			? Number.parseInt(lower.slice(2), 16)
			: lower.startsWith("#")
				? Number.parseInt(lower.slice(1), 10)
				: Number.NaN;
		return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

export function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
			.replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, "")
			.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
			.replace(/<[^>]+>/g, ""),
	)
		.replace(/[ \t]+/g, " ")
		.replace(/\n\s*\n\s*/g, "\n\n")
		.trim();
}
