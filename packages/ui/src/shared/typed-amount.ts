const AMOUNT = /^(?:\d+|\d{1,3}(?:[,\s]\d{2,3})*[,\s]\d{3}|(?=\.\d))(?:\.\d*)?$/;

export const typedAmount = (typed: string) => {
	const amount = typed.trim().replace(/^\$\s*/, "");
	return AMOUNT.test(amount) ? Number(amount.replace(/[,\s]/g, "")) : Number.NaN;
};

export function typedCap(typed: string, unit: "usd" | "tokens"): number {
	if (!typed.replace(/[$\s]/g, "")) return 0;
	const cap = typedAmount(typed);
	return unit === "tokens" && !Number.isInteger(cap) ? Number.NaN : cap;
}
