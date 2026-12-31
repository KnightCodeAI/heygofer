export const typedDollars = (typed: string) => {
	const amount = typed.replace(/[$\s]/g, "");
	return /^(?:\d+|\d{1,3}(?:,\d{3})+|(?=\.\d))(?:\.\d*)?$/.test(amount)
		? Number(amount.replaceAll(",", ""))
		: Number.NaN;
};
