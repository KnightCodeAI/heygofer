import type { Sql } from "@heygofer/ports";
import { AccountState } from "./state.ts";

function isTimeZone(name: string): boolean {
	if (!/^[A-Za-z]/.test(name)) return false;
	try {
		new Intl.DateTimeFormat("en", { timeZone: name });
		return true;
	} catch {
		return false;
	}
}

export async function takeDeviceTimeZone(sql: Sql, accountId: string, timeZone: string): Promise<void> {
	const state = new AccountState(sql, accountId);
	if (isTimeZone(timeZone) && (await state.profile()).timeZone === "UTC") await state.updateProfile({ timeZone });
}
