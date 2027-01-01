const AMOUNT = /^(?:\d+|\d{1,3}(?:[,\s]\d{2,3})*[,\s]\d{3}|(?=\.\d))(?:\.\d*)?$/;

export const typedAmount = (typed: string) => {
	const text = typed.trim().replace(/^\$\s*/, "");
	const amount = AMOUNT.test(text) ? Number(text.replace(/[,\s]/g, "")) : Number.NaN;
	return Number.isFinite(amount * 100) ? amount : Number.NaN;
};

export function typedCap(typed: string, unit: "usd" | "tokens"): number {
	if (!typed.replace(/[$\s]/g, "")) return 0;
	const cap = typedAmount(typed);
	return unit === "tokens" && !Number.isInteger(cap) ? Number.NaN : cap;
}
