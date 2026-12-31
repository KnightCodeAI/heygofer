import type { Sql } from "@heygofer/ports";

const tail = (requestId: string) => `-${requestId.slice(-12)}`;

export function namedId(name: string, otherwise: string, requestId?: string): string {
	const base =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || otherwise;
	return base + (requestId ? tail(requestId) : `-${crypto.randomUUID().slice(0, 6)}`);
}

export async function idFromRequest(
	sql: Sql,
	table: "bots" | "bot_groups",
	requestId: string,
): Promise<string | undefined> {
	const { rows } = await sql.query<{ id: string }>(`SELECT id FROM ${table} WHERE right(id, 13) = $1`, [
		tail(requestId),
	]);
	return rows[0]?.id;
}
