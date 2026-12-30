import type { Account, ModelOption, ModelRef } from "@heygofer/protocol";
import { ChevronDown, Monitor, Plus, Star, UserRound } from "../../primitives/icons/index.ts";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useId, useRef, useState } from "react";
import { cx } from "../../primitives/cx.ts";
import { Popover } from "../../primitives/Popover.tsx";
import { useToast } from "../../primitives/Toast.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { Tooltip } from "../../primitives/Tooltip.tsx";
import { navigate } from "../../framework/routes.ts";
import { useResource, useStore } from "../../client/store.ts";
import {
	FAVORITES,
	initialTab,
	listedModels,
	nextThinking,
	priceText,
	providerTabs,
	toggleFavorite,
} from "./model-list.ts";
import { providerMark } from "./provider-marks.ts";
import { useDerivedState, useEventListener, useLayoutMeasure, usePointerMoved } from "../../framework/hooks.ts";
import { flushSync } from "react-dom";

export const THINKING_LABELS: Record<string, string> = { off: "Off", low: "Low", medium: "Medium", high: "High" };

export const modelLabel = (model: Pick<ModelOption, "name" | "images">) =>
	model.images ? model.name : `${model.name} · text only`;

const CONNECT = "connect";

export const modelKey = (model: Pick<ModelRef, "provider" | "modelId">) => `${model.provider}/${model.modelId}`;

export function useModels(): ModelOption[] {
	const { data } = useResource("models", (api) => api.listModels({}));
	return data?.models ?? [];
}

type Ref = Pick<ModelRef, "provider" | "modelId">;

export function useFavoriteModels(): {
	favorites: Ref[];
	toggle?: (model: Ref) => void;
	error: Error | undefined;
	reload: () => void;
} {
	const store = useStore();
	const toast = useToast();
	const { data, error, reload } = useResource("account", (api) => api.getAccount({}));
	if (!data) return { favorites: [], error, reload };
	return {
		favorites: data.favoriteModels ?? [],
		error: undefined,
		reload,
		toggle: (model) => {
			const starred = (list: readonly Ref[]) => list.some((other) => modelKey(other) === modelKey(model));
			const was = starred(data.favoriteModels ?? []);
			const change = (list: Ref[]) => (starred(list) === was ? toggleFavorite(list, model) : list);
			store
				.save<Account>(
					"account",
					(account) => ({ ...account, favoriteModels: change(account.favoriteModels ?? []) }),
					({ favoriteModels }) => store.api.updateAccount({ favoriteModels }),
				)
				.catch(() => toast({ text: "Favorites were not saved", tone: "error" }));
		},
	};
}

const providerSpoken = (name: string, signIn: boolean) => (signIn ? `${name}, signed in` : name);

export function ProviderMark({ provider, name, signIn }: { provider: string; name: string; signIn?: boolean }) {
	const mark = providerMark(provider);
	return (
		<span className="kb-provider-mark" aria-hidden>
			{provider.startsWith("local-") ? (
				<Monitor className="kb-provider-mark__glyph" strokeWidth={1.75} />
			) : mark ? (
				<svg className="kb-provider-mark__glyph" viewBox="0 0 24 24" fill="currentColor">
					{mark.map((path) => (
						<path
							key={path.d}
							d={path.d}
							fillRule={path.evenodd ? "evenodd" : undefined}
							clipRule={path.evenodd ? "evenodd" : undefined}
							opacity={path.opacity}
						/>
					))}
				</svg>
			) : (
				<span className="kb-provider-mark__initial" data-initial={(name.trim()[0] ?? "?").toUpperCase()} />
			)}
			{signIn && (
				<span className="kb-provider-mark__badge" data-sign-in="">
					<UserRound strokeWidth={3} />
				</span>
			)}
		</span>
	);
}

export interface ModelPickerProps {
	value: ModelRef | null;
	onChange: (model: ModelRef | null) => void;
	label?: string;
	models?: ModelOption[];
	thinking?: boolean;
	none?: string;
	placeholder?: string;
	dataRef?: string;
	forAllBots?: (model: ModelRef) => void;
}

export function ModelPicker({
	value,
	onChange,
	label = "Model",
	models: given,
	thinking = false,
	none,
	placeholder = "Choose",
	dataRef,
	forAllBots,
}: ModelPickerProps) {
	const all = useModels();
	const { data: listed, error, reload } = useResource("models", (api) => api.listModels({}));
	const models = given ?? all;
	const [open, setOpen] = useState(false);
	const [scope, setScope] = useState<"bot" | "all">("bot");
	const current = value ? models.find((m) => modelKey(m) === modelKey(value)) : undefined;
	if (models.length === 0 && !none && !given && !listed)
		return <NotLoaded error={error} onRetry={reload} what="your models" />;
	if (models.length === 0 && !none)
		return (
			<p className="kb-settings__hint">
				No models yet.{" "}
				<button
					type="button"
					className="kb-link-button"
					onClick={() => navigate({ name: "settings", section: "providers" })}
				>
					Connect a provider
				</button>
			</p>
		);
	const level = thinking && current ? nextThinking(current, value?.thinking) : undefined;
	const text = !value
		? (none ?? placeholder)
		: current
			? `${modelLabel(current)}${level ? ` · ${THINKING_LABELS[level] ?? level}` : ""}`
			: `${value.modelId} (unavailable)`;
	return (
		<Popover
			open={open}
			onOpenChange={setOpen}
			align="end"
			label="Models"
			className="kb-model-picker"
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				(event.currentTarget as HTMLElement).querySelector<HTMLInputElement>(".kb-model-picker__search")?.focus();
			}}
			trigger={
				<button
					type="button"
					role="combobox"
					aria-expanded={open}
					aria-haspopup="dialog"
					aria-label={label}
					className="kb-select__trigger kb-model-picker__trigger"
					data-ref={dataRef}
				>
					{current && (
						<ProviderMark
							provider={current.provider}
							name={current.providerName ?? current.provider}
							signIn={current.signIn}
						/>
					)}
					<span className="kb-model-picker__value">{text}</span>
					<span className="kb-select__icon">
						<ChevronDown size={10} strokeWidth={2} />
					</span>
				</button>
			}
		>
			{forAllBots && (
				<div className="kb-model-picker__scope" role="radiogroup" aria-label="Apply to">
					{(["bot", "all"] as const).map((item) => (
						<button
							key={item}
							type="button"
							role="radio"
							aria-checked={scope === item}
							className="kb-model-picker__scope-option"
							onClick={() => setScope(item)}
						>
							{item === "bot" ? "This bot" : "All bots"}
						</button>
					))}
				</div>
			)}
			<ModelList
				models={models}
				value={value}
				thinking={thinking}
				none={none}
				onConnect={() => setOpen(false)}
				onPick={(next, close) => {
					if (forAllBots && scope === "all" && next) forAllBots(next);
					else onChange(next);
					if (close) setOpen(false);
				}}
			/>
		</Popover>
	);
}

const isStarKey = (event: KeyboardEvent) => event.key === "Enter" && (event.ctrlKey || event.metaKey);

function ModelList({
	models,
	value,
	thinking,
	none,
	onPick,
	onConnect,
}: {
	models: ModelOption[];
	value: ModelRef | null;
	thinking: boolean;
	none: string | undefined;
	onPick: (model: ModelRef | null, close: boolean) => void;
	onConnect: () => void;
}) {
	const { favorites, toggle, error: favoritesError, reload: reloadFavorites } = useFavoriteModels();
	const { data: providerList } = useResource("providers", (api) => api.listProviders({}));
	const connectable = (providerList?.providers ?? []).filter(
		(provider) => provider.status === "available" || provider.status === "reconnect",
	);
	const [tab, setTab] = useState(() => initialTab(models, favorites, value));
	const [query, setQuery] = useState("");
	const id = useId();
	const levelsRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	// An open dialog locks scrolling everywhere outside its own box, and this panel sits outside it (in the top layer).
	// Scrolls that start here stop here, before the lock's document listener can cancel them; the list scrolls itself.
	const keep = (event: Event) => event.stopPropagation();
	useEventListener(bodyRef, "wheel", keep, { passive: true });
	useEventListener(bodyRef, "touchmove", keep, { passive: true });
	const searching = query.trim().length > 0;
	const rows = listedModels(models, { tab, query, favorites });
	const showNone = none !== undefined && !searching;
	const count = rows.length + (showNone ? 1 : 0);
	const chosenIndex = (() => {
		if (!value) return showNone ? 0 : -1;
		const index = rows.findIndex((m) => modelKey(m) === modelKey(value));
		return index < 0 ? -1 : index + (showNone ? 1 : 0);
	})();
	const [rawHighlight, setHighlight] = useDerivedState(searching ? 0 : Math.max(chosenIndex, 0), [tab, query]);
	const highlight = Math.min(rawHighlight, Math.max(count - 1, 0));
	const current = value ? models.find((m) => modelKey(m) === modelKey(value)) : undefined;
	const levels = thinking && current && current.thinking.length > 0 ? current.thinking : [];
	const level = current ? nextThinking(current, value?.thinking) : undefined;
	const rowModel = (index: number) => rows[index - (showNone ? 1 : 0)];

	const pick = (index: number) => {
		if (showNone && index === 0) return onPick(null, true);
		const model = rowModel(index);
		if (!model) return;
		const ref: ModelRef = { provider: model.provider, modelId: model.modelId };
		if (!thinking || model.thinking.length === 0) return onPick(ref, true);
		flushSync(() => {
			onPick({ ...ref, thinking: nextThinking(model, value?.thinking)! }, false);
			setTab(model.provider);
			setQuery("");
		});
		levelsRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
	};
	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing || count === 0) return;
		const moves: Record<string, number> = {
			ArrowDown: (highlight + 1) % count,
			ArrowUp: (highlight - 1 + count) % count,
			Home: 0,
			End: count - 1,
		};
		if (event.key in moves) {
			event.preventDefault();
			setHighlight(moves[event.key]!);
		} else if (isStarKey(event)) {
			event.preventDefault();
			const model = rowModel(highlight);
			if (model) toggle?.(model);
		} else if (event.key === "Enter") {
			event.preventDefault();
			pick(highlight);
		}
	};
	const pointerMoved = usePointerMoved();
	const optionId = (index: number) => `${id}-option-${index}`;
	const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘Enter" : "Ctrl+Enter";

	return (
		<div className="kb-model-picker__body" ref={bodyRef}>
			{!searching && (
				<div className="kb-model-picker__rail" role="tablist" aria-orientation="vertical" aria-label="Providers">
					<RailTab label="Favorites" selected={tab === FAVORITES} onSelect={() => setTab(FAVORITES)}>
						<span className="kb-provider-mark" aria-hidden>
							<Star className="kb-provider-mark__glyph" strokeWidth={1.75} />
						</span>
					</RailTab>
					{providerTabs(models).map((item) => (
						<RailTab
							key={item.id}
							label={providerSpoken(item.name, item.signIn)}
							tooltip={item.signIn ? `${item.name} · signed in` : item.name}
							selected={tab === item.id}
							onSelect={() => setTab(item.id)}
						>
							<ProviderMark provider={item.id} name={item.name} signIn={item.signIn} />
						</RailTab>
					))}
					{connectable.length > 0 && (
						<RailTab label="Connect a provider" selected={tab === CONNECT} onSelect={() => setTab(CONNECT)}>
							<span className="kb-provider-mark" aria-hidden>
								<Plus className="kb-provider-mark__glyph" strokeWidth={1.75} />
							</span>
						</RailTab>
					)}
				</div>
			)}
			<div className="kb-model-picker__main">
				<input
					className="kb-model-picker__search"
					role="combobox"
					aria-label="Search models"
					aria-expanded="true"
					aria-controls={`${id}-list`}
					aria-autocomplete="list"
					aria-activedescendant={count > 0 ? optionId(highlight) : undefined}
					aria-keyshortcuts="Control+Enter Meta+Enter"
					placeholder="Search models"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={onKeyDown}
				/>
				<div className="kb-model-picker__list" role="listbox" id={`${id}-list`} aria-label="Models">
					{showNone && (
						<Row
							id={optionId(0)}
							label={none}
							selected={!value}
							highlighted={highlight === 0}
							onHover={(event) => pointerMoved(event) && setHighlight(0)}
							onPick={() => pick(0)}
						/>
					)}
					{rows.map((model, i) => {
						const index = i + (showNone ? 1 : 0);
						const name = model.providerName ?? model.provider;
						const starred = favorites.some((f) => modelKey(f) === modelKey(model));
						return (
							<Row
								key={modelKey(model)}
								id={optionId(index)}
								label={modelLabel(model)}
								price={priceText(model.price)}
								provider={
									searching || tab === FAVORITES
										? { id: model.provider, name, signIn: model.signIn === true }
										: undefined
								}
								selected={value !== null && modelKey(value) === modelKey(model)}
								highlighted={highlight === index}
								onHover={(event) => pointerMoved(event) && setHighlight(index)}
								onPick={() => pick(index)}
								star={
									toggle && {
										on: starred,
										name: `${model.name}, ${providerSpoken(name, model.signIn === true)}`,
										shortcut,
										toggle: () => toggle(model),
									}
								}
							/>
						);
					})}
					{(tab === CONNECT || searching) &&
						connectable
							.filter((provider) => !searching || provider.name.toLowerCase().includes(query.trim().toLowerCase()))
							.map((provider) => (
								<div
									key={`connect-${provider.provider}`}
									className="kb-model-picker__row kb-model-picker__connect"
									role="none"
								>
									<ProviderMark provider={provider.provider} name={provider.name} />
									<span className="kb-model-picker__connect-name">{provider.name}</span>
									<span className="kb-model-picker__connect-state">
										{provider.status === "reconnect" ? "Needs reconnecting" : "Not connected"}
									</span>
									<button
										type="button"
										className="kb-model-picker__connect-button"
										onClick={() => {
											onConnect();
											navigate({ name: "settings", section: "providers" });
										}}
									>
										{provider.status === "reconnect" ? "Reconnect" : "Connect"}
									</button>
								</div>
							))}
					{!toggle && !searching && tab === FAVORITES && (
						<NotLoaded error={favoritesError} onRetry={reloadFavorites} what="your favorites" />
					)}
					{rows.length === 0 && tab !== CONNECT && (toggle || searching || tab !== FAVORITES) && (
						<p className="kb-model-picker__empty">
							{searching
								? "No models found"
								: tab === FAVORITES
									? "No favorites yet. Star a model to keep it here."
									: "No models here"}
						</p>
					)}
				</div>
			</div>
			{levels.length > 0 && (
				<div className="kb-model-picker__levels" role="radiogroup" aria-label="Thinking" ref={levelsRef}>
					<span className="kb-model-picker__levels-title" aria-hidden>
						Thinking
					</span>
					{levels.map((item) => (
						<button
							key={item}
							type="button"
							role="radio"
							aria-checked={item === level}
							className="kb-model-picker__level"
							onClick={() => onPick({ ...value!, thinking: item }, true)}
						>
							{THINKING_LABELS[item] ?? item}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

function RailTab({
	label,
	tooltip = label,
	selected,
	onSelect,
	children,
}: {
	label: string;
	tooltip?: string;
	selected: boolean;
	onSelect: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip content={tooltip} side="right" className="kb-model-picker__tooltip">
			<button type="button" role="tab" aria-selected={selected} className="kb-model-picker__tab" onClick={onSelect}>
				{children}
				<span className="kb-visually-hidden">{label}</span>
			</button>
		</Tooltip>
	);
}

function Row({
	id,
	label,
	price,
	provider,
	selected,
	highlighted,
	onHover,
	onPick,
	star,
}: {
	id: string;
	label: string;
	price?: { short: string; spoken: string };
	provider?: { id: string; name: string; signIn: boolean };
	selected: boolean;
	highlighted: boolean;
	onHover: (event: MouseEvent) => void;
	onPick: () => void;
	star?: { on: boolean; name: string; shortcut: string; toggle: () => void };
}) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutMeasure(ref, (row) => void (highlighted && row.scrollIntoView?.({ block: "nearest" })), [highlighted]);
	return (
		<div className="kb-model-picker__row" role="none">
			<div
				ref={ref}
				id={id}
				role="option"
				aria-selected={selected}
				data-highlighted={highlighted ? "" : undefined}
				className="kb-menu__item kb-model-picker__option"
				onMouseMove={onHover}
				onMouseDown={(event) => event.preventDefault()}
				onClick={onPick}
			>
				{provider && <ProviderMark provider={provider.id} name={provider.name} signIn={provider.signIn} />}
				<span className="kb-menu__item-label">{label}</span>
				{provider && <span className="kb-visually-hidden">{providerSpoken(provider.name, provider.signIn)}</span>}
				{price && (
					<span className="kb-menu__item-hint" title={price.spoken}>
						<span aria-hidden>{price.short}</span>
						<span className="kb-visually-hidden">, {price.spoken}</span>
					</span>
				)}
			</div>
			{star && (
				<button
					type="button"
					tabIndex={-1}
					className={cx("kb-model-picker__star", star.on && "kb-model-picker__star--on")}
					aria-label={`${star.on ? "Unstar" : "Star"} ${star.name}`}
					aria-pressed={star.on}
					title={`${star.on ? "Unstar" : "Star"} (${star.shortcut})`}
					onMouseDown={(event) => event.preventDefault()}
					onClick={star.toggle}
				>
					<Star size={12} strokeWidth={2} fill={star.on ? "currentColor" : "none"} aria-hidden />
				</button>
			)}
		</div>
	);
}
