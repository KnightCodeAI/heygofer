import type { Page } from "@heygofer/protocol";
import { Copy, ExternalLink, Globe, Lock, X } from "../../primitives/icons/index.ts";
import { type ReactElement, useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { IconButton } from "../../primitives/IconButton.tsx";
import { Popover } from "../../primitives/Popover.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { isGone, NotLoaded } from "../../primitives/settings-parts.tsx";
import { useResource, useStore } from "../../client/store.ts";
import { PageBlocks } from "./blocks/PageBlocks.tsx";
import { PageFrame, pageCode } from "./PageFrame.tsx";
import { useEventListener, useLeave, pageWindow } from "../../framework/hooks.ts";
import { useCopy } from "../../primitives/use-copy.ts";
import { useViewFocus } from "../../framework/return-focus.ts";

export function PageStage({ pageId, onClose }: { pageId: string; onClose: () => void }) {
	const { data: page, error, reload } = useResource(`page:${pageId}`, (api) => api.getPage({ id: pageId }));
	const root = useRef<HTMLDivElement>(null);
	useViewFocus(root);
	useEventListener<KeyboardEvent>(
		pageWindow,
		"keydown",
		(event) => event.key === "Escape" && !event.defaultPrevented && onClose(),
	);
	return (
		<div
			ref={root}
			className="kb-page-stage"
			role="dialog"
			tabIndex={-1}
			aria-label={page?.title ?? "Page"}
			data-ref="page-stage"
		>
			<header className="kb-page-stage__bar">
				<IconButton label="Back to chat" icon={<X size={16} />} onClick={onClose} />
				{page && <PageTitle page={page} />}
				{page ? <ShareButton page={page} /> : <span />}
			</header>
			{isGone(error) ? (
				<p className="kb-pane__empty">This page does not exist, or it was deleted.</p>
			) : !page ? (
				<div className="kb-page-stage__blocks">
					<div className="kb-view__inner">
						<NotLoaded error={error} onRetry={reload} />
					</div>
				</div>
			) : pageCode(page) ? (
				<PageFrame page={page} className="kb-page-stage__frame" />
			) : (
				<div className="kb-page-stage__blocks">
					<div className="kb-view__inner">
						<PageBlocks blocks={page.blocks} pageId={page.id} botId={page.ownerBotId} />
					</div>
				</div>
			)}
		</div>
	);
}

function PageTitle({ page }: { page: Page }) {
	const store = useStore();
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState(page.title);
	const save = async () => {
		setEditing(false);
		const title = value.trim();
		if (!title || title === page.title) return setValue(page.title);
		const next = await store.api.updatePage({ id: page.id, baseVersion: page.version, title });
		store.set(`page:${page.id}`, () => next);
		store.reload("pages");
	};
	const leave = useLeave<HTMLInputElement>(() => {
		if (editing) void save();
	});
	if (editing)
		return (
			<span className="kb-page-stage__title">
				<span aria-hidden="true">{page.icon ?? "📄"}</span>
				<input
					className="kb-page-stage__title-input"
					aria-label="Page title"
					value={value}
					autoFocus
					onFocus={(event) => {
						leave.onFocus(event);
						event.currentTarget.select();
					}}
					onChange={(event) => setValue(event.target.value)}
					onBlur={leave.onBlur}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.currentTarget.blur();
						if (event.key === "Escape") {
							event.preventDefault();
							setValue(page.title);
							setEditing(false);
						}
					}}
				/>
			</span>
		);
	return (
		<button
			type="button"
			className="kb-page-stage__title"
			aria-label={`${page.title}, rename`}
			onClick={() => {
				setValue(page.title);
				setEditing(true);
			}}
		>
			<span aria-hidden="true">{page.icon ?? "📄"}</span>
			<span className="kb-page-stage__title-text">{page.title}</span>
		</button>
	);
}

function ShareButton({ page }: { page: Page }) {
	return (
		<SharePopover
			page={page}
			trigger={
				<Button variant="secondary" className="kb-page-stage__share">
					Share
				</Button>
			}
		/>
	);
}

export function SharePopover({
	page,
	trigger,
	open,
	onOpenChange,
}: {
	page: Pick<Page, "id" | "title">;
	trigger: ReactElement;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	const store = useStore();
	const toast = useToast();
	const copyText = useCopy();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const key = `page-share:${page.id}`;
	const { data: share, error, reload } = useResource(key, (api) => api.getPageShare({ id: page.id }));
	const setAccess = async (access: "private" | "link") => {
		const next = await store.api.setPageShare({ id: page.id, access });
		store.set(key, () => next);
	};
	const link = share && (share.url ?? `${location.origin}/pages/${encodeURIComponent(page.id)}`);
	return (
		<Popover
			label={`Share "${page.title}"`}
			align="end"
			className="kb-share"
			open={open}
			onOpenChange={onOpenChange}
			trigger={trigger}
		>
			<p className="kb-share__title">Share “{page.title}”</p>
			<div className="kb-share__owner">
				<span className="kb-share__avatar" aria-hidden="true">
					{(account?.name || account?.email || "?").slice(0, 2).toUpperCase()}
				</span>
				<span className="kb-share__who">{account?.email ?? account?.name}</span>
				<span className="kb-share__role">Owner</span>
			</div>
			<NotLoaded error={share ? undefined : error} onRetry={reload} what="who can open this page" />
			<div className="kb-share__access" role="radiogroup" aria-label="Who can open this page">
				{(
					[
						["private", <Lock key="i" size={14} />, "Only you", "Only you can open this page"],
						["link", <Globe key="i" size={14} />, "Anyone with the link", "No sign-in needed"],
					] as const
				).map(([access, icon, label, detail]) => (
					<button
						key={access}
						type="button"
						role="radio"
						aria-checked={share?.access === access}
						className="kb-share__option"
						onClick={() => void setAccess(access)}
					>
						<span className="kb-share__option-icon">{icon}</span>
						<span>
							<span className="kb-share__option-label">{label}</span>
							<span className="kb-share__option-detail">{detail}</span>
						</span>
					</button>
				))}
			</div>
			<div className="kb-share__actions">
				<Button
					variant="secondary"
					disabled={!link}
					onClick={() =>
						link &&
						void copyText(link, link).then((copied) => copied && toast({ text: "Link copied", tone: "success" }))
					}
				>
					<Copy size={14} /> Copy link
				</Button>
				<Button variant="secondary" disabled={!link} onClick={() => window.open(link, "_blank", "noopener,noreferrer")}>
					<ExternalLink size={14} /> Open in browser
				</Button>
			</div>
		</Popover>
	);
}
