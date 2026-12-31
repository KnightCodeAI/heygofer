export const withItem = <T>(list: readonly T[], item: T, on: boolean): T[] => [
	...list.filter((other) => other !== item),
	...(on ? [item] : []),
];
