import { useEventListener } from "../framework/hooks.ts";
import { currentHref, navigate } from "../framework/routes.ts";

const worker = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;

export function useNotificationOpens(): void {
	useEventListener<MessageEvent<{ open?: unknown } | null>>(worker, "message", ({ data, ports }) => {
		if (typeof data?.open !== "string") return;
		ports[0]?.postMessage("opened");
		if (data.open !== currentHref()) navigate(data.open);
	});
}
