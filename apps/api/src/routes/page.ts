import type { Principal } from "@heygofer/core/auth";
import { getApproval, gate } from "@heygofer/core/approvals";
import { putFile } from "@heygofer/core/files";
import { pageMarkdown, PageRefused, PageStore } from "@heygofer/core/pages";
import { appendAccountEvent } from "@heygofer/db";
import type { Approval } from "@heygofer/protocol";
import type { Sql } from "@heygofer/ports";
import { ROUTINE_HANDLERS } from "./routine.ts";
import type { Handlers, RouteDependencies } from "./index.ts";
import { HttpError } from "./index.ts";
import { refusing } from "./refusal.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const inPages = <T>(deps: RouteDependencies, principal: Principal, work: (pages: PageStore, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(new PageStore(sql, principal.accountId), sql);
		} catch (error) {
			if (error instanceof PageRefused) throw error.message === "no such page" ? notFound("such page") : new HttpError(400, "refused", error.message);
			throw error;
		}
	});

const pageOf = async (deps: RouteDependencies, principal: Principal, id: string) => {
	const page = await inPages(deps, principal, (pages) => pages.get(id));
	if (!page) throw notFound(`page ${id}`);
	return page;
};

const pageChanged = (deps: RouteDependencies, principal: Principal, pageId: string, version: number) =>
	appendAccountEvent(deps.pool, principal.accountId, { kind: "page", pageId, version });

const shareOf = async (deps: RouteDependencies, principal: Principal, id: string): Promise<{ access: "private" | "link"; url?: string }> => {
	const token = await inPages(deps, principal, (pages) => pages.shareToken(id));
	return token ? { access: "link", url: `${deps.routineRoutes.appOrigin}/p/${token}` } : { access: "private" };
};

export const PAGE_HANDLERS: Handlers = {
	listPages: async (deps, principal, { q }) => ({ pages: await inPages(deps, principal, (pages) => pages.list(q ?? "")) }),
	getPage: async (deps, principal, { id }) => pageOf(deps, principal, id),
	updatePage: async (deps, principal, { id, baseVersion, title, blocks }) => {
		const page = await inPages(deps, principal, (pages) =>
			pages.update(id, { kind: "user" }, { baseVersion, ...(title !== undefined ? { title } : {}), ...(blocks !== undefined ? { blocks } : {}) }),
		);
		await pageChanged(deps, principal, page.id, page.version);
		return page;
	},
	deletePage: async (deps, principal, { id }) => {
		await pageOf(deps, principal, id);
		await inPages(deps, principal, (pages) => pages.delete(id, { kind: "user" }));
		await pageChanged(deps, principal, id, 0);
		return { ok: true };
	},
	pinPage: async (deps, principal, { id, pinned }) => {
		const page = await pageOf(deps, principal, id);
		await inPages(deps, principal, (pages) => pages.pin(id, pinned));
		await pageChanged(deps, principal, id, page.version);
		return { ok: true };
	},
	listPageVersions: async (deps, principal, { id }) => ({
		versions: (await inPages(deps, principal, (pages) => pages.versions(id))).map((version) => ({ version: version.version, updatedAt: version.at, author: version.author })),
	}),
	getPageVersion: async (deps, principal, { id, version }) => {
		const page = await inPages(deps, principal, (pages) => pages.version(id, Number(version)));
		if (!page) throw notFound(`version ${version} of ${id}`);
		return page;
	},
	restorePageVersion: async (deps, principal, { id, version }) => {
		const page = await inPages(deps, principal, async (pages) => {
			const old = await pages.version(id, Number(version));
			if (!old) throw notFound(`version ${version} of ${id}`);
			return pages.update(id, { kind: "user" }, { title: old.title, blocks: old.blocks });
		});
		await pageChanged(deps, principal, page.id, page.version);
		return page;
	},
	pressPageButton: async (deps, principal, { id, blockId, action, label }) => {
		const page = await pageOf(deps, principal, id);
		const block = page.blocks.find((candidate) => candidate.id === blockId);
		const pressed = block?.type === "button" ? { action: block.action, label: block.label } : block?.type === "html" && action ? { action, label: label ?? (action.kind === "routine" ? "Run routine" : action.tool) } : undefined;
		if (!pressed) throw notFound(`button ${blockId}`);
		if (pressed.action.kind === "routine") {
			const { routineId } = pressed.action;
			const { rows } = await deps.database.account(principal.accountId, (sql) =>
				sql.query<{ bot_id: string }>("SELECT bot_id FROM routines WHERE id = $1", [routineId]),
			);
			if (rows[0]?.bot_id !== page.ownerBotId) throw notFound(`routine ${routineId}`);
			const run = await ROUTINE_HANDLERS.testRoutine!(deps, principal, { id: routineId });
			return { runId: run.id };
		}
		const { appId, tool, args = {} } = pressed.action;
		const target = await refusing(
			"connector",
			() => deps.connectorRoutes.actionTarget(principal.accountId, page.ownerBotId, { appId, tool, args }),
			undefined,
			"Composio did not answer, so nothing was sent. Try again in a minute.",
		);
		const result = await gate(deps.gateContext(principal, page.ownerBotId), { tool: `${appId}.${tool}`, title: pressed.label, target, args }, { alwaysAsk: true });
		if (result.decision === "refuse") throw new HttpError(403, "blocked", "One of your Block rules covers this, so it did not run.");
		await deps.cardsChanged(principal.accountId, page.ownerBotId);
		if (result.decision !== "ask") return {};
		const approval = await deps.database.account(principal.accountId, (sql) => getApproval(sql, result.approvalId));
		if (!approval) return {};
		const { actionId: _action, createdAt: _created, ...plain } = approval;
		return { approval: plain as Approval };
	},
	getPageShare: async (deps, principal, { id }) => shareOf(deps, principal, id),
	setPageShare: async (deps, principal, { id, access }) => {
		await pageOf(deps, principal, id);
		await inPages(deps, principal, (pages) => pages.setShare(id, access));
		return shareOf(deps, principal, id);
	},
	exportPage: async (deps, principal, { id }) => {
		const page = await pageOf(deps, principal, id);
		const file = await putFile(deps.files, principal.accountId, { name: `${page.title}.md`, kind: "bot-output", botId: page.ownerBotId, mime: "text/markdown" }, pageMarkdown(page));
		return { fileId: file.id };
	},
};
