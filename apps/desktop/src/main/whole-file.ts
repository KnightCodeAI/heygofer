import { renameSync, rmSync, writeFileSync } from "node:fs";

export function writeWhole(path: string, data: string | Buffer): void {
	const next = `${path}.new`;
	try {
		writeFileSync(next, data, { mode: 0o600, flush: true });
		try {
			renameSync(next, path);
		} catch {
			writeFileSync(path, data, { mode: 0o600, flush: true });
		}
	} finally {
		try {
			rmSync(next, { force: true });
		} catch (error) {
			console.error(`${next} was not removed`, error);
		}
	}
}
