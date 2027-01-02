import type { Page } from "@heygofer/protocol";
import { ChevronLeft, Download, History, Pin, PinOff, Share } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { BotAvatar } from "../../primitives/avatar/BotAvatar.tsx";
import { formatDay } from "../../framework/time.ts";
import { IconButton } from "../../primitives/IconButton.tsx";
import { Menu, MenuItem } from "../../primitives/Menu.tsx";
import { navigate } from "../../framework/routes.ts";
import { useBots, useResource, useStore } from "../../client/store.ts";
import { useToast } from "../../primitives/Toast.tsx";
import { isGone, NotLoaded } from "../../primitives/settings-parts.tsx";
import { pageIcon, pagesHref } from "./Library.tsx";
import { PageBlocks } from "../../shared/pages/blocks/PageBlocks.tsx";
import { PageFrame, pageCode } from "../../shared/pages/PageFrame.tsx";
import { SharePopover } from "../../shared/pages/PageStage.tsx";
import { saveFrom } from "../../framework/save-file.ts";

export function shownVersion(preview: { pageId: string; page: Page } | undefined, pageId: string): Page | undefined {
	return preview?.pageId === pageId ? preview.page : undefined;
}

export function PageView({ pageId }: { pageId: string }) {
	const store = useStore();
	const toast = useToast();
	const key = `page:${pageId}`;
	const { data: page, error, reload } = useResource(key, (api) => api.getPage({ id: pageId }));
	const { data: bots } = useBots();
	const [preview, setPreview] = useState<{ pageId: string; page: Page }>();
	const version = shownVersion(preview, pageId);
	const setVersion = (page: Page | undefined) => setPreview(page && { pageId: page.id, page });
	const { data: versions } = useResource(`page-versions:${pageId}:${page?.version}`, (api) =>
		api.listPageVersions({ id: pageId }),
	);
	if (isGone(error)) return <PageMissing />;
	if (!page)
		return (
			<div className="kb-view">
				<div className="kb-view__inner">
					<NotLoaded error={error} onRetry={reload} />
				</div>
			</div>
		);
	const shown = version ?? page;
	const owner = bots?.bots.find((b) => b.id === page.ownerBotId);
	const failed = (text: string) => (cause: unknown) =>
		toast({ text, detail: cause instanceof Error ? cause.message : undefined, tone: "error" });
	const save = (patch: { pinned?: boolean }) =>
		void store.api.updatePage({ id: page.id, baseVersion: page.version, ...patch }).then((next) => {
			store.set(key, () => next);
			store.reload("pages");
		}, failed("The page could not be saved"));
	const exportMarkdown = () =>
		void store.api
			.exportPage({ id: page.id, format: "markdown" })
			.then(({ fileId }) => store.api.getFile({ id: fileId }))
			.then(({ url }) => saveFrom(url), failed("The page could not be exported"));
	return (
		<div className="kb-view kb-page">
			<div className="kb-view__inner">
				<button type="button" className="kb-browser__back" onClick={() => navigate(pagesHref())}>
					<ChevronLeft size={14} />
					<span>Pages</span>
				</button>
				<header className="kb-page__head">
					<h1 className="kb-view__title">
						{pageIcon(shown.icon) && <span className="kb-page__icon">{pageIcon(shown.icon)}</span>}
						{shown.title}
					</h1>
					<div className="kb-page__actions">
						<IconButton
							label={page.pinned ? "Unpin" : "Pin"}
							icon={page.pinned ? <PinOff size={16} /> : <Pin size={16} />}
							onClick={() => save({ pinned: !page.pinned })}
						/>
						<Menu
							label="Versions"
							align="end"
							trigger={<IconButton label="Version history" icon={<History size={16} />} />}
						>
							{(versions?.versions ?? [])
								.slice()
								.sort((a, b) => b.version - a.version)
								.map((v) => (
									<MenuItem
										key={v.version}
										onSelect={() =>
											v.version === page.version
												? setVersion(undefined)
												: void store.api
														.getPageVersion({ id: page.id, version: String(v.version) })
														.then(setVersion, failed(`Version ${v.version} could not be opened`))
										}
									>
										Version {v.version} ·{" "}
										{v.author === "user" ? "You" : (bots?.bots.find((b) => b.id === v.author)?.name ?? "A bot")} ·{" "}
										{formatDay(v.updatedAt)}
									</MenuItem>
								))}
						</Menu>
						<IconButton label="Export as Markdown" icon={<Download size={16} />} onClick={exportMarkdown} />
						<SharePopover page={page} trigger={<IconButton label="Share" icon={<Share size={16} />} />} />
					</div>
				</header>
				<p className="kb-page__meta">
					{owner && (
						<span className="kb-page__owner" data-avatar-box="">
							<BotAvatar bot={owner} size={16} />
						</span>
					)}
					{owner?.name ?? "A bot"} · Updated {formatDay(page.updatedAt)}
				</p>
				{version && (
					<div className="kb-page__version" role="status">
						Showing version {version.version}.
						<button
							type="button"
							className="kb-link-button"
							onClick={() =>
								void store.api.restorePageVersion({ id: page.id, version: String(version.version) }).then(
									(next) => {
										store.set(key, () => next);
										setVersion(undefined);
									},
									failed(`Version ${version.version} could not be restored`),
								)
							}
						>
							Restore it
						</button>
						<button type="button" className="kb-link-button" onClick={() => setVersion(undefined)}>
							Back to the latest
						</button>
					</div>
				)}
				{pageCode(shown) ? (
					<PageFrame page={shown} className="kb-page__frame" />
				) : (
					<PageBlocks blocks={shown.blocks} pageId={page.id} botId={page.ownerBotId} />
				)}
			</div>
		</div>
	);
}

function PageMissing() {
	return (
		<div className="kb-view">
			<div className="kb-view__inner">
				<h1 className="kb-view__title">Nothing here</h1>
				<p className="kb-settings__hint">This page does not exist, or it was deleted.</p>
			</div>
		</div>
	);
}
