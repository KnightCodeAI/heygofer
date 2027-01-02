import type { SearchHit } from "@heygofer/protocol";
import { useMemo } from "react";
import { useBots, useResource, useStore } from "../client/store.ts";
import type { Route } from "../framework/routes.ts";
import { usePromise } from "../framework/hooks.ts";
import { delay, formatStamp } from "../framework/time.ts";

export interface Hit {
	key: string;
	title: string;
	snippet?: string;
	kind: SearchHit["kind"] | "routine";
	route: Route | string;
}

export function useSearch(query: string): {
	hits: Hit[];
	moreMessages: boolean;
	messagesSearched?: "part" | "none";
	noWord: boolean;
	searching: boolean;
	failed: boolean;
	retry: () => void;
} {
	const store = useStore();
	const { data } = useBots();
	const asked = query.trim();
	const needle = asked.toLowerCase();
	const { data: routines } = useResource(needle.length >= 2 ? "routines:all" : null, (api) => api.listRoutines({}));
	const remote = usePromise(
		async (signal) => {
			await delay(150, signal);
			return store.api.search({ q: asked }, { signal });
		},
		needle.length >= 2 ? [store, asked] : null,
	);
	const { retry } = remote;
	const failed = needle.length >= 2 && remote.error !== undefined;
	const found = needle.length >= 2 && !failed ? remote.data : undefined;
	const searching = needle.length >= 2 && remote.loading;
	return useMemo(() => {
		const bots = (data?.bots ?? []).filter((b) => !b.archived && (!needle || b.name.toLowerCase().includes(needle)));
		const groups = (data?.groups ?? []).filter((g) => !needle || g.name.toLowerCase().includes(needle));
		const local: Hit[] = [
			...bots.map((b): Hit => ({
				key: `bot:${b.id}`,
				title: b.name,
				snippet: b.purpose,
				kind: "bot",
				route: { name: "bot", botId: b.id, pane: "closed" },
			})),
			...groups.map((g): Hit => ({
				key: `group:${g.id}`,
				title: g.name,
				kind: "group",
				route: { name: "group", groupId: g.id },
			})),
			...(needle.length >= 2 ? (routines?.routines ?? []) : []).flatMap((routine): Hit[] => {
				const bot = data?.bots.find((b) => b.id === routine.botId && !b.archived);
				return bot && routine.name.toLowerCase().includes(needle)
					? [
							{
								key: `routine:${routine.id}`,
								title: routine.name,
								snippet: bot.name,
								kind: "routine",
								route: { name: "bot", botId: bot.id, pane: "routines", routineId: routine.id },
							},
						]
					: [];
			}),
		];
		const seen = new Set(local.map((h) => h.key));
		const fromServer = (found?.hits ?? [])
			.map((hit) => toHit(hit))
			.filter((hit): hit is Hit => hit !== undefined && !seen.has(hit.key));
		const answered = searching ? undefined : found?.messagesSearched;
		return {
			hits: [...local, ...fromServer],
			moreMessages: found?.moreMessages === true,
			...(answered === "part" || answered === "none" ? { messagesSearched: answered } : {}),
			noWord: needle.length === 1 || answered === "no-word",
			searching,
			failed,
			retry,
		};
	}, [data, needle, routines, found, searching, failed, retry]);
}

function toHit(hit: SearchHit): Hit | undefined {
	switch (hit.kind) {
		case "bot":
			return {
				key: `bot:${hit.id}`,
				title: hit.title,
				snippet: hit.snippet,
				kind: "bot",
				route: { name: "bot", botId: hit.id, pane: "closed" },
			};
		case "group":
			return {
				key: `group:${hit.id}`,
				title: hit.title,
				kind: "group",
				route: { name: "group", groupId: hit.id },
			};
		case "message":
			return hit.botId || hit.groupId
				? {
						key: `message:${hit.groupId ?? hit.botId}:${hit.id}`,
						title: hit.title,
						snippet: [hit.at === undefined ? undefined : formatStamp(hit.at), hit.snippet].filter(Boolean).join(" · "),
						kind: "message",
						route: `${hit.groupId ? `/groups/${encodeURIComponent(hit.groupId)}` : `/bots/${encodeURIComponent(hit.botId!)}`}?${new URLSearchParams({ ...(hit.routineId ? { routine: hit.routineId } : {}), entry: hit.id })}`,
					}
				: undefined;
		case "page":
			return { key: `page:${hit.id}`, title: hit.title, kind: "page", route: { name: "page", pageId: hit.id } };
		case "skill":
			return {
				key: `skill:${hit.id}`,
				title: hit.title,
				snippet: hit.snippet,
				kind: "skill",
				route: { name: "skills" },
			};
	}
}
