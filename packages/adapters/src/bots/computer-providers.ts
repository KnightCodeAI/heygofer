import { readAccount } from "@heygofer/core/account";
import { randomToken } from "@heygofer/core/auth";
import { type ComputerProvider, computerMeta, parseComputerName, setComputerMeta } from "@heygofer/core/computers";
import type { Database } from "@heygofer/ports";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DockerComputerProvider } from "../providers/computer/docker/index.ts";
import { type E2BHandle, E2BComputerProvider } from "../providers/computer/e2b/index.ts";
import { computerImageFor, type ManagedTemplate, managedTemplateName } from "../providers/computer/e2b/template.ts";
import { FakeComputerProvider } from "../testing/fake-computer.ts";

function sharedFake(fake: FakeComputerProvider, file: string, database: Database): ComputerProvider {
	const guarded = <T>(run: () => Promise<T>): Promise<T> =>
		database.system("fake computer: state", async (sql) => {
			await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`fake-computer:${file}`]);
			if (existsSync(file)) fake.loadState(readFileSync(file, "utf8"));
			try {
				return await run();
			} finally {
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, fake.saveState());
			}
		});
	return new Proxy(fake, {
		get(target, property) {
			const value = Reflect.get(target, property, target) as unknown;
			if (typeof value !== "function" || property === "saveState" || property === "loadState") return value;
			if (property === "exportWorkspace")
				return (id: string) =>
					(async function* () {
						yield* await guarded(async () => {
							const parts: Uint8Array[] = [];
							for await (const part of target.exportWorkspace(id)) parts.push(part);
							return parts;
						});
					})();
			return (...args: unknown[]) =>
				guarded(async () => (value as (...args: unknown[]) => unknown).apply(target, args));
		},
	});
}

export interface ComputerSettings {
	provider: "e2b" | "docker" | "fake";
	e2b: { apiKey?: string; template: string; apiUrl?: string };
	managedTemplate?: ManagedTemplate;
	supervisor?: { url: string; token: string };
	idleMs?: number;
	fakeStateDir?: string;
}

export function computerSettingsFrom(env: Readonly<Record<string, string | undefined>>): ComputerSettings {
	const idle = env.BOTS_DEV_SEED === "1" ? Number(env.BOTS_DEV_COMPUTER_IDLE_MS) : Number.NaN;
	const apiKey = env.E2B_API_KEY?.trim();
	const apiUrl = env.E2B_API_URL?.trim();
	const supervisorUrl = env.COMPUTER_SUPERVISOR_URL?.trim();
	const supervisorToken = env.COMPUTER_SUPERVISOR_TOKEN?.trim();
	const provider =
		env.COMPUTER_PROVIDER?.trim() === "docker"
			? "docker"
			: env.COMPUTER_PROVIDER?.trim() === "fake" && env.BOTS_DEV_SEED === "1"
				? "fake"
				: "e2b";
	const pinned = env.E2B_TEMPLATE?.trim();
	const template = pinned || managedTemplateName(env.BOTS_VERSION);
	return {
		provider,
		e2b: {
			template,
			...(apiKey ? { apiKey } : {}),
			...(apiUrl ? { apiUrl } : {}),
		},
		...(provider === "e2b" && apiKey && !pinned
			? {
					managedTemplate: {
						apiKey,
						name: template,
						image: computerImageFor(env.BOTS_VERSION),
						...(apiUrl ? { apiUrl } : {}),
					},
				}
			: {}),
		...(supervisorUrl && supervisorToken
			? { supervisor: { url: supervisorUrl.replace(/\/$/, ""), token: supervisorToken } }
			: {}),
		...(idle > 0 ? { idleMs: idle } : {}),
		...(env.BOTS_DEV_SEED === "1" && env.BOTS_DEV_FAKE_COMPUTER_DIR?.trim()
			? { fakeStateDir: env.BOTS_DEV_FAKE_COMPUTER_DIR.trim() }
			: {}),
	};
}

export function computerProviders(
	settings: ComputerSettings,
	database: Database,
): (computer: string) => ComputerProvider {
	const fakes = new Map<string, FakeComputerProvider>();
	return (computer) => {
		if (settings.provider === "fake") {
			const fake = fakes.get(computer) ?? new FakeComputerProvider();
			fakes.set(computer, fake);
			return settings.fakeStateDir
				? sharedFake(fake, join(settings.fakeStateDir, `${encodeURIComponent(computer)}.json`), database)
				: fake;
		}
		const { accountId } = parseComputerName(computer);
		const bridgeToken = () =>
			database.account(accountId, async (sql) => {
				const existing = await computerMeta(sql, computer, "bridge_token");
				if (existing) return existing;
				const token = randomToken(24);
				await setComputerMeta(sql, accountId, computer, "bridge_token", token);
				return token;
			});
		const bootEnv = async (): Promise<Record<string, string>> => {
			const timeZone = await database
				.account(accountId, async (sql) => (await readAccount(sql, accountId)).timeZone)
				.catch(() => undefined);
			return timeZone ? { TZ: timeZone } : {};
		};
		if (settings.provider === "docker") {
			if (!settings.supervisor)
				throw new Error(
					"The computer is not configured: COMPUTER_PROVIDER is docker, and COMPUTER_SUPERVISOR_URL and " +
						'COMPUTER_SUPERVISOR_TOKEN are not set (infra/README.md, "Computers").',
				);
			return new DockerComputerProvider({
				supervisorUrl: settings.supervisor.url,
				supervisorToken: settings.supervisor.token,
				computer,
				bridgeToken,
				env: bootEnv,
			});
		}
		return new E2BComputerProvider({
			apiKey: settings.e2b.apiKey,
			template: settings.e2b.template,
			...(settings.e2b.apiUrl ? { apiUrl: settings.e2b.apiUrl } : {}),
			bridgeToken,
			env: bootEnv,
			load: () =>
				database.account(accountId, async (sql) => {
					const stored = await computerMeta(sql, computer, "e2b_sandbox");
					return stored ? (JSON.parse(stored) as E2BHandle) : undefined;
				}),
			save: (handle) =>
				database.account(accountId, (sql) =>
					setComputerMeta(sql, accountId, computer, "e2b_sandbox", handle && JSON.stringify(handle)),
				),
		});
	};
}
