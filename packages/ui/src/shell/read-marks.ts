import type { Bot, Group } from "@heygofer/protocol";
import { BOTS, type BotList, useStore } from "../client/store.ts";
import { usePageVisible } from "../framework/document.ts";
import { pageWindow, useEventListener, useInterval, usePromise } from "../framework/hooks.ts";
import { currentHref, parseRoute } from "../framework/routes.ts";

export const KEPT_UNREAD = "kept-unread";

const ASK_AGAIN_MS = 10_000;

export function useReadMarks(open: Bot | Group | undefined): string | undefined {
	const store = useStore();
	const visible = usePageVisible();
	const letGo = () => {
		const kept = store.peek<string>(KEPT_UNREAD);
		if (kept === undefined) return;
		const url = new URL(currentHref(), "http://local");
		const route = parseRoute(url.pathname, url.search);
		if (route.name !== "bot" || route.botId !== kept) store.set<string>(KEPT_UNREAD, () => undefined);
	};
	useEventListener(pageWindow, "kb:navigate", letGo);
	useEventListener(pageWindow, "popstate", letGo);
	const seen = open && visible && store.peek<string>(KEPT_UNREAD) !== open.id ? open : undefined;
	const marked = seen !== undefined && seen.unread > 0;
	const { retry } = usePromise(
		async () => {
			if (!seen) return;
			await ("memberIds" in seen
				? store.api.markGroupRead({ groupId: seen.id })
				: store.api.markUnread({ botId: seen.id, unread: false }));
			const list = store.peek<BotList>(BOTS);
			if ([...(list?.bots ?? []), ...(list?.groups ?? [])].some(({ id, unread }) => id === seen.id && unread > 0))
				store.reload(BOTS);
		},
		marked ? [seen.id, seen.unread] : null,
	);
	useInterval(retry, marked ? ASK_AGAIN_MS : null);
	return seen?.id;
}
