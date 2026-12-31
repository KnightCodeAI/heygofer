import { type Page, type PageTheme, pageDocument, pageMessage } from "@heygofer/protocol";
import { useMemo, useRef, useState } from "react";
import { useToast } from "../../primitives/Toast.tsx";
import { useBot, useStore } from "../../client/store.ts";
import { useResolvedTheme } from "../../framework/theme.ts";
import { useEventListener, pageWindow } from "../../framework/hooks.ts";
import { notStarted } from "./not-started.ts";

export const PAGE_SANDBOX = "allow-scripts";

export function pageCode(page: Page) {
	const block = page.blocks.find((candidate) => candidate.type === "html");
	return block?.type === "html" ? block : undefined;
}

const THEME_SOURCES: Record<keyof PageTheme, string> = {
	"--bg": "--kb-color-page",
	"--surface": "--kb-color-surface",
	"--surface-2": "--kb-color-fill",
	"--text": "--kb-color-text",
	"--text-2": "--kb-color-text-secondary",
	"--text-3": "--kb-color-text-tertiary",
	"--border": "--kb-color-border",
	"--accent": "--kb-color-accent",
	"--on-accent": "--kb-color-on-accent",
	"--danger": "--kb-color-danger",
	"--success": "--kb-color-success",
	"--warning": "--kb-color-warning",
	"--font": "--kb-font-sans",
	"--mono": "--kb-font-mono",
};

function hostTheme(): PageTheme {
	const style = getComputedStyle(document.documentElement);
	const theme: PageTheme = {};
	for (const [name, source] of Object.entries(THEME_SOURCES)) {
		const value = style.getPropertyValue(source).trim();
		if (value) theme[name as keyof PageTheme] = value;
	}
	return theme;
}

export interface PageFrameProps {
	page: Page;
	preview?: boolean;
	className?: string;
}

export function PageFrame({ page, preview, className }: PageFrameProps) {
	const store = useStore();
	const toast = useToast();
	const bot = useBot(page.ownerBotId);
	const scheme = useResolvedTheme();
	const frame = useRef<HTMLIFrameElement>(null);
	const code = pageCode(page);
	const [height, setHeight] = useState<number>();
	const srcDoc = useMemo(
		() => (code ? pageDocument({ html: code.html, data: code.data, theme: hostTheme(), scheme, preview }) : ""),
		[code, scheme, preview],
	);
	useEventListener<MessageEvent>(code ? pageWindow : null, "message", (event) => {
		if (!code || event.source !== frame.current?.contentWindow) return;
		const message = pageMessage(event.data);
		if (!message) return;
		if (message.type === "height") setHeight(message.height);
		else if (preview) return;
		else if (message.type === "link") window.open(message.url, "_blank", "noopener,noreferrer");
		else
			void store.api
				.pressPageButton({
					id: page.id,
					blockId: code.id,
					action:
						message.type === "routine"
							? { kind: "routine", routineId: message.routineId }
							: { kind: "connector", appId: message.appId, tool: message.tool, args: message.args as never },
					...(message.label ? { label: message.label } : {}),
				})
				.then((result) =>
					toast(
						result.approval
							? { text: "That needs your approval first", detail: "It is in the chat.", tone: "warning" }
							: { text: "Started", tone: "success" },
					),
				)
				.catch((error: unknown) => toast({ ...notStarted(error), bot }));
	});
	if (!code) return null;
	return (
		<iframe
			ref={frame}
			className={className ?? "kb-page-frame"}
			title={page.title}
			sandbox={PAGE_SANDBOX}
			referrerPolicy="no-referrer"
			allow=""
			srcDoc={srcDoc}
			data-height={height}
			tabIndex={preview ? -1 : undefined}
		/>
	);
}
