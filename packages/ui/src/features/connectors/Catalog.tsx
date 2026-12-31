import { CATALOG_CATEGORIES, type CatalogCategory, type CatalogEntry } from "@heygofer/protocol";
import { ArrowUpRight, ChevronRight, CircleAlert, Plus } from "../../primitives/icons/index.ts";
import { useState } from "react";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { AppTile, BrowserDialog, Chips, Row, SearchRow, Section } from "../../primitives/browser.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { navigate, setViewParam, useViewParam, currentHref } from "../../framework/routes.ts";
import { useResource } from "../../client/store.ts";
import { AddServer } from "./AddServer.tsx";
import { ConnectorPage } from "./ConnectorPage.tsx";

export const CATEGORY_LABELS: Record<CatalogCategory, string> = {
	developer: "Developer tools",
	productivity: "Productivity",
	"google-workspace": "Google Workspace",
	"microsoft-365": "Microsoft 365",
	"crm-sales": "CRM and sales",
	"marketing-social": "Marketing and social",
	seo: "SEO",
	support: "Support",
	hr: "HR",
	finance: "Finance",
	data: "Data",
};

const SECTION_ROWS = 6;

export function Catalog({ appId, onClose }: { appId?: string; onClose: () => void }) {
	const { data, error, reload } = useResource("catalog", (api) => api.listCatalog({}));
	const entries = data?.entries ?? [];
	return (
		<BrowserDialog title="Connect apps" onClose={onClose} side={data && <ConnectedButton entries={entries} />}>
			{appId ? (
				<ConnectorPage appId={appId} />
			) : data ? (
				<CatalogBrowser entries={entries} />
			) : (
				<div className="kb-browser__scroll">
					<NotLoaded error={error} onRetry={reload} />
				</div>
			)}
		</BrowserDialog>
	);
}

type Filter = CatalogCategory | "all" | "connected" | "recommended";

interface CatalogSection {
	id: string;
	title: string;
	entries: CatalogEntry[];
	more: boolean;
}

export function catalogSections(
	found: CatalogEntry[],
	categories: CatalogCategory[],
	filter: Filter,
): CatalogSection[] {
	const full = (id: string, title: string, entries: CatalogEntry[]) => [{ id, title, entries, more: false }];
	if (filter === "connected")
		return full(
			"connected",
			"Your apps",
			found.filter((e) => e.connection),
		);
	const candidates = found.filter((e) => !e.connection);
	if (filter === "recommended") return full("recommended", "Recommended for you", candidates);
	if (filter !== "all")
		return full(
			filter,
			CATEGORY_LABELS[filter],
			found.filter((e) => e.category === filter),
		);
	const recommended = candidates.slice(0, SECTION_ROWS);
	const shown = new Set(recommended.map((e) => e.id));
	const capped = (id: string, title: string, entries: CatalogEntry[], total = entries.length) => ({
		id,
		title,
		entries: entries.slice(0, SECTION_ROWS),
		more: total > SECTION_ROWS,
	});
	return [
		capped("recommended", "Recommended for you", recommended, candidates.length),
		...categories.map((c) =>
			capped(
				c,
				CATEGORY_LABELS[c],
				found.filter((e) => e.category === c && !shown.has(e.id)),
			),
		),
	].filter((section) => section.entries.length > 0);
}

let lastCatalog = "/connectors";
export const catalogHref = () => lastCatalog;
const rememberCatalog = () => {
	lastCatalog = currentHref();
};

function CatalogBrowser({ entries }: { entries: CatalogEntry[] }) {
	const query = useViewParam("q") ?? "";
	const view = useViewParam("view");
	const setQuery = (value: string) => setViewParam("q", value || null, { replace: true });
	const setFilter = (next: Filter) => setViewParam("view", next === "all" ? null : next);
	const [adding, setAdding] = useState(false);
	const problem = useViewParam("problem");
	const needle = query.trim().toLowerCase();
	const matches = (e: CatalogEntry) =>
		!needle || `${e.name} ${e.maker} ${e.description}`.toLowerCase().includes(needle);
	const categories = CATALOG_CATEGORIES.filter((c) => entries.some((e) => e.category === c));
	const filter: Filter =
		view === "connected" || view === "recommended" || categories.includes(view as CatalogCategory)
			? (view as Filter)
			: "all";
	const found = entries.filter(matches);
	const sections =
		needle && filter === "all"
			? [{ id: "results", title: "Results", entries: found, more: false }]
			: catalogSections(found, categories, filter);
	return (
		<>
			<SearchRow
				label="Search apps"
				placeholder="Search across apps and skills"
				value={query}
				onChange={setQuery}
				side={
					<>
						<button
							type="button"
							className="kb-browser__side kb-browser__side--plain"
							onClick={() => setAdding(true)}
							data-ref="add-server-open"
						>
							<Plus size={16} aria-hidden />
							Add your own
						</button>
						<button
							type="button"
							className="kb-browser__side"
							onClick={() => navigate({ name: "new", tab: "templates" })}
						>
							<span className="kb-browser__side-mark" aria-hidden>
								<BotAvatarView shape="blob" color="black" size={18} />
							</span>
							Bot templates
							<ArrowUpRight size={16} className="kb-browser__side-arrow" />
						</button>
					</>
				}
			/>
			{problem && (
				<p className="kb-server-status kb-browser__problem" data-state="error" role="alert">
					<CircleAlert size={14} aria-hidden />
					<span>{problem}</span>
				</p>
			)}
			<Chips
				label="Categories"
				value={filter}
				onChange={(next) => setFilter(next as Filter)}
				items={[{ value: "all", label: "All" }, ...categories.map((c) => ({ value: c, label: CATEGORY_LABELS[c] }))]}
			/>
			<div className="kb-browser__scroll">
				{sections.map((section) => (
					<Section
						key={section.id}
						title={section.title}
						more={section.more ? () => setFilter(section.id as Filter) : undefined}
						empty={section.id === "connected" ? "No apps connected yet." : undefined}
					>
						{section.entries.map((entry) => (
							<AppRow key={entry.id} entry={entry} />
						))}
					</Section>
				))}
				{needle && sections.every((s) => s.entries.length === 0) && (
					<div className="kb-browser__empty kb-browser__empty--action">
						<p>No apps match "{query}".</p>
						<button type="button" className="kb-pill" onClick={() => setAdding(true)}>
							<Plus size={14} aria-hidden /> Add your own server
						</button>
					</div>
				)}
			</div>
			{adding && <AddServer onClose={() => setAdding(false)} />}
		</>
	);
}

export function oneLine(description: string | undefined, max = 90): string | undefined {
	const text = description?.replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	const sentence = /^.+?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
	return sentence.length <= max ? sentence : `${sentence.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
}

export const connectWord = ({ connection }: CatalogEntry) =>
	connection?.pending ? "Sign in" : connection?.status === "reconnect" ? "Reconnect" : "Connect";

function AppRow({ entry }: { entry: CatalogEntry }) {
	const href = `/connectors/${encodeURIComponent(entry.id)}`;
	const state = entry.connection?.status;
	const action = state === "connected" ? "Manage" : connectWord(entry);
	return (
		<Row
			icon={<AppTile entry={entry} />}
			title={entry.name}
			detail={
				state === "connected"
					? entry.health?.status === "error"
						? "Not responding"
						: "Connected"
					: state === "reconnect"
						? "Needs sign-in"
						: (oneLine(entry.description) ?? (entry.maker !== entry.name ? entry.maker : undefined))
			}
			href={href}
			onOpen={rememberCatalog}
			action={
				<button
					type="button"
					className="kb-pill"
					onClick={() => {
						rememberCatalog();
						navigate(state === "connected" ? href : `${href}?connect=1`);
					}}
					aria-label={`${action}${action === "Sign in" ? " to" : ""} ${entry.name}`}
				>
					{action}
				</button>
			}
		/>
	);
}

function ConnectedButton({ entries }: { entries: CatalogEntry[] }) {
	const mine = entries.filter((e) => e.connection);
	const attention = mine.filter((e) => e.connection?.status === "reconnect").length;
	const connected = mine.length - attention;
	return (
		<button
			type="button"
			className="kb-browser__connected"
			aria-label="Your apps"
			aria-description={`${connected} connected${attention > 0 ? `, ${attention} ${attention === 1 ? "needs" : "need"} attention` : ""}`}
			data-ref="app-connect"
			onClick={() => navigate("/connectors?view=connected")}
		>
			<span className="kb-browser__stack">
				{mine.slice(0, 2).map((entry) => (
					<span key={entry.id} className="kb-browser__stack-item">
						<AppTile entry={entry} size={18} />
					</span>
				))}
			</span>
			<span>
				{connected} connected
				{attention > 0 && (
					<span className="kb-browser__attention">
						{" "}
						· {attention} {attention === 1 ? "needs" : "need"} attention
					</span>
				)}
			</span>
			<ChevronRight size={16} />
		</button>
	);
}
