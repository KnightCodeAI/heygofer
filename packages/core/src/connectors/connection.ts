import type { CatalogEntry } from "@heygofer/protocol";

export interface Connection {
	status: "connected" | "reconnect";
	connectedAt: number;
	pending?: true;
	usageNote?: string;
	permissions?: CatalogEntry["permissions"];
}

export function connectionNow(
	before: Connection | undefined,
	status: Connection["status"],
	connectedAt = before?.connectedAt ?? Date.now(),
): Connection {
	const { pending, ...kept } = before ?? { pending: true };
	return { ...kept, status, connectedAt, ...(pending && status === "reconnect" ? { pending } : {}) };
}
