export interface AppAccount {
	id: string;
	label: string;
	main: boolean;
	status: "connected" | "pending" | "reconnect";
}

export const extraStatus = (
	row: Pick<AppAccount, "status"> & { approved: boolean; open: boolean },
): AppAccount["status"] => (row.approved || (row.status === "pending" && row.open) ? row.status : "reconnect");

export const mainAccount = <Row extends { extra: boolean; approved: boolean }>(rows: readonly Row[]): Row | undefined =>
	rows.findLast((row) => !row.extra && row.approved) ?? rows.findLast((row) => !row.extra);
