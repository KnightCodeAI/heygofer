export interface SharedPlace {
	latitude: number;
	longitude: number;
	name?: string;
	address?: string;
}

const listed = (parts: readonly (string | undefined)[]) =>
	parts
		.map((part) => part?.replace(/\s+/g, " ").trim())
		.filter(Boolean)
		.join(", ");

export function placeText(place: SharedPlace): string {
	const named = listed([place.name, place.address]);
	return `(A place${named ? `: ${named}` : ""}. Latitude ${place.latitude}, longitude ${place.longitude}.)`;
}

export function contactText(name: string | undefined, reachedAt: readonly (string | undefined)[]): string {
	return `(A contact: ${listed([name, ...reachedAt]) || "with no name or number"}.)`;
}

export function pollText(question: string | undefined, options: readonly (string | undefined)[]): string {
	return `(A poll: ${listed([question]) || "with no question"} Options: ${listed(options) || "none"}.)`;
}

export const stickerText = (shows: string | undefined) => `(A sticker${shows ? `: ${listed([shows])}` : ""}.)`;
