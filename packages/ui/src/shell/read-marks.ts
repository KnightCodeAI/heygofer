import type { Bot, Group } from "@heygofer/protocol";
import { BOTS, KEPT_UNREAD, useChatCurrent, useStore } from "../client/store.ts";
import { usePageVisible } from "../framework/document.ts";
import { pageWindow, useEventListener, useInterval, usePromise, useStayed } from "../framework/hooks.ts";
import { currentHref, isOverlay, parseRoute } from "../framework/routes.ts";

const ASK_AGAIN_MS = 10_000;
const LOOKED_AT_MS = 1_000;

export function useReadMarks(open: Bot | Group | undefined): string | undefined {
	const store = useStore();
	const visible = usePageVisible();
	const letGo = () => {
		const kept = store.peek<string>(KEPT_UNREAD);
		if (kept === undefined) return;
		const url = new URL(currentHref(), "http://local");
		const route = parseRoute(url.pathname, url.search);
		if (!isOverlay(route) && (route.name !== "bot" || route.botId !== kept))
			store.set<string>(KEPT_UNREAD, () => undefined);
	};
	useEventListener(pageWindow, "kb:navigate", letGo);
	useEventListener(pageWindow, "popstate", letGo);
	const current = useChatCurrent(open && ("memberIds" in open ? { groupId: open.id } : { botId: open.id }));
	const seen = open && current && visible && store.peek<string>(KEPT_UNREAD) !== open.id ? open : undefined;
	const lookedAt = useStayed(seen?.id, LOOKED_AT_MS);
	const marked = seen !== undefined && lookedAt && seen.unread > 0;
	const { retry } = usePromise(
		async () => {
			if (!seen) return;
			await ("memberIds" in seen
				? store.api.markGroupRead({ groupId: seen.id, seen: seen.unread })
				: store.api.markUnread({ botId: seen.id, unread: false, seen: seen.unread }));
		},
		marked ? [seen.id, seen.unread] : null,
	);
	const askAgain = () => {
		retry();
		store.reload(BOTS);
	};
	useInterval(askAgain, marked ? ASK_AGAIN_MS : null);
	return seen?.id;
}
