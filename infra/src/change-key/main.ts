import { importKek, rewrapAccountKeys } from "@heygofer/core/vault";
import { databaseUrls, openDatabase, scopedDatabase } from "@heygofer/db";

const value = (name: string) => {
	const set = process.env[name]?.trim();
	if (!set) throw new Error(`${name} is not set`);
	return set;
};

async function changeKey(): Promise<void> {
	const current = value("ENCRYPTION_KEY");
	const next = value("NEW_ENCRYPTION_KEY");
	if (next === current) throw new Error("NEW_ENCRYPTION_KEY is the key already in use.");
	const [from, to] = [await importKek(current), await importKek(next, "NEW_ENCRYPTION_KEY")];
	const database = openDatabase(databaseUrls(process.env).url, { applicationName: "change-key", poolMax: 1 });
	try {
		const { changed, already } = await scopedDatabase(database.pool).system("change the encryption key", (sql) =>
			rewrapAccountKeys(sql, from, to),
		);
		console.info(
			`Account keys moved to NEW_ENCRYPTION_KEY: ${changed}${already ? ` (${already} already were)` : ""}. Set ENCRYPTION_KEY to it before you start the services.`,
		);
	} finally {
		await database.close();
	}
}

await changeKey().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
