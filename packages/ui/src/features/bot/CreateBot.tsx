import { useMediaQuery, useMoment } from "../../framework/hooks.ts";
import { ApiError, AVATAR_COLORS, type Avatar, type Template } from "@heygofer/protocol";
import { ChevronLeft } from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { useAvatarReaction } from "../../primitives/avatar/BotAvatar.tsx";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { PICKER_SHAPES } from "../../framework/avatar/shapes.ts";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { Tabs } from "../../primitives/Tabs.tsx";
import { navigate } from "../../framework/routes.ts";
import { answerInTime, BOTS, type BotList, useStore } from "../../client/store.ts";
import { ImportAgent } from "./ImportAgent.tsx";
import { Templates } from "./Templates.tsx";
import { flushSync } from "react-dom";

export type CreateTab = "create" | "templates" | "import";

const pick = <T,>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;

export function CreateBot({ tab, onClose }: { tab: CreateTab; onClose: () => void }) {
	const store = useStore();
	const [name, setName] = useState(store.unmadeBot?.name ?? "");
	const [avatar, setAvatar] = useState<Avatar>(
		() => store.unmadeBot?.avatar ?? { shape: pick(PICKER_SHAPES), color: pick(AVATAR_COLORS) },
	);
	const [template, setTemplate] = useState(store.unmadeBot?.template);
	const [error, setError] = useState<string>();
	const [noModel, setNoModel] = useState<"providers" | "models">();
	const [busy, setBusy] = useState(false);
	const [requestId] = useState(() => crypto.randomUUID());
	const nameField = useRef<HTMLInputElement>(null);
	const made = useRef(false);
	const creating = useRef(false);
	const touch = useMediaQuery("(pointer: coarse)");
	const [isTyping, onType] = useMoment();
	const [reaction, react] = useAvatarReaction();
	const pickAvatar = (next: Avatar) => {
		setAvatar(next);
		react("excited");
	};
	const go = (next: CreateTab) => navigate({ name: "new", tab: next }, { replace: true });

	const create = async () => {
		if (creating.current) return;
		creating.current = true;
		setBusy(true);
		setError(undefined);
		setNoModel(undefined);
		try {
			const bot = await answerInTime(
				store.api.createBot({ name: name.trim(), avatar, templateId: template?.id, requestId }),
				() => store.reload(BOTS),
			);
			store.set<BotList>(
				BOTS,
				(list) => list && { ...list, bots: [...list.bots.filter((other) => other.id !== bot.id), bot] },
			);
			store.reload(BOTS);
			made.current = true;
			store.keepUnmadeBot();
			navigate({ name: "bot", botId: bot.id, pane: "closed" });
		} catch (cause) {
			if (cause instanceof ApiError && cause.code === "model_required") {
				const found = await answerInTime(store.api.listModels({}), () => undefined).catch(() => undefined);
				setNoModel(found?.models.length === 0 ? "providers" : "models");
			} else setError(describeError(cause));
			react("confused");
		} finally {
			creating.current = false;
			setBusy(false);
		}
	};
	const close = () => {
		store.keepUnmadeBot();
		onClose();
	};
	const setUpModel = () => {
		store.keepUnmadeBot({ name, avatar, template });
		navigate({ name: "settings", section: noModel === "providers" ? "providers" : "account" });
	};
	const useTemplate = (chosen: Template) => {
		setTemplate(chosen);
		setName(chosen.name);
		setError(undefined);
		setAvatar(chosen.avatar);
		go("create");
	};

	const tabs = (
		<Tabs
			label="Ways to start"
			value={tab === "import" ? "templates" : tab}
			onValueChange={(next) => go(next as CreateTab)}
			listClassName="kb-create__tabs"
			items={[
				{ value: "create", label: "From scratch", disabled: busy },
				{ value: "templates", label: "Templates", disabled: busy },
			]}
		/>
	);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && close()}
			title={tab === "import" ? "Import an agent" : "Create new bot"}
			width={440}
			className="kb-create"
			dataRef="dialog"
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				(tab === "create" ? nameField.current : (event.currentTarget as HTMLElement | null))?.focus();
			}}
			focusNext={() => {
				if (!made.current) return undefined;
				return touch ? null : document.querySelector<HTMLElement>('[data-ref="prompt-field"]');
			}}
			footer={
				tab === "import" ? undefined : (
					<>
						{tabs}
						<span className="kb-create__spacer" />
						<Button variant="secondary" disabled={busy} onClick={close} data-ref="cancel">
							Cancel
						</Button>
						{tab === "create" && (
							<Button
								variant="primary"
								disabled={!name.trim() || busy}
								title={name.trim() ? undefined : "Add a name to create the bot"}
								onClick={() => void create()}
								data-ref="create"
							>
								Create bot
							</Button>
						)}
					</>
				)
			}
		>
			{tab === "create" && (
				<div className="kb-dialog__body kb-create__body">
					<div className="kb-create__form">
						<span className="kb-create__preview">
							<span className="kb-create__avatar" data-avatar-box="">
								<BotAvatarView
									shape={avatar.shape}
									color={avatar.color}
									state={busy ? "spawning" : isTyping ? "listening" : "idle"}
									reaction={reaction}
									size={122}
									pointerArea=".kb-create__preview"
								/>
							</span>
						</span>
						<Input
							ref={nameField}
							className="kb-create__name"
							aria-label="Bot name"
							placeholder="Name your bot"
							value={name}
							maxLength={60}
							onChange={(event) => {
								setName(event.target.value);
								setError(undefined);
								onType();
							}}
							onKeyDown={(event) => event.key === "Enter" && name.trim() && void create()}
							data-ref="name-input"
						/>
						{template && (
							<p className="kb-create__note">
								From the {template.name} template.{" "}
								<button type="button" className="kb-link-button" onClick={() => setTemplate(undefined)}>
									Start blank
								</button>
							</p>
						)}
						{noModel && (
							<p className="kb-create__error" role="alert">
								{noModel === "providers"
									? "Bots run on your own AI provider, and none is connected yet."
									: "New bots need a model to run on."}{" "}
								<button type="button" className="kb-link-button" onClick={setUpModel}>
									{noModel === "providers" ? "Connect a provider" : "Choose a model"}
								</button>
							</p>
						)}
						{error && (
							<p className="kb-create__error" role="alert">
								{error}
							</p>
						)}
						<AvatarPicker value={avatar} onChange={pickAvatar} />
					</div>
				</div>
			)}
			{tab === "templates" && <Templates onPick={useTemplate} onImport={() => go("import")} />}
			{tab === "import" && (
				<ImportAgent
					tabs={
						<Button variant="subtle" onClick={() => go("templates")}>
							<ChevronLeft size={14} aria-hidden />
							Templates
						</Button>
					}
					onCancel={close}
				/>
			)}
		</Dialog>
	);
}

export function AvatarPicker({ value, onChange }: { value: Avatar; onChange: (avatar: Avatar) => void }) {
	return (
		<div className="kb-avatar-picker">
			<div
				className="kb-avatar-picker__shapes"
				role="radiogroup"
				aria-label="Character shape"
				data-ref="shape-group"
				onKeyDown={(event) => {
					const next = step(PICKER_SHAPES, value.shape, event.key);
					if (!next) return;
					event.preventDefault();
					focusChecked(event.currentTarget, () => onChange({ ...value, shape: next }));
				}}
			>
				{PICKER_SHAPES.map((shape, i) => (
					<button
						key={shape}
						type="button"
						role="radio"
						aria-checked={value.shape === shape}
						tabIndex={value.shape === shape ? 0 : -1}
						aria-label={`${shape} character shape`}
						className="kb-avatar-picker__shape"
						data-ref={i === 0 ? "shape-option" : undefined}
						onClick={() => onChange({ ...value, shape })}
					>
						<span className="kb-avatar-picker__mark" data-avatar-box="">
							<BotAvatarView shape={shape} color={value.color} size={40} isFollowingPointer={false} hasOutline />
						</span>
					</button>
				))}
			</div>
			<div
				className="kb-avatar-picker__colors"
				role="radiogroup"
				aria-label="Character color"
				data-ref="color-group"
				onKeyDown={(event) => {
					const next = step(AVATAR_COLORS, value.color, event.key);
					if (!next) return;
					event.preventDefault();
					focusChecked(event.currentTarget, () => onChange({ ...value, color: next }));
				}}
			>
				{AVATAR_COLORS.map((color, i) => (
					<button
						key={color}
						type="button"
						role="radio"
						aria-checked={value.color === color}
						tabIndex={value.color === color ? 0 : -1}
						aria-label={`${color[0]!.toUpperCase()}${color.slice(1)} character color`}
						className="kb-avatar-picker__color"
						data-ref={i === 0 ? "color-option" : undefined}
						onClick={() => onChange({ ...value, color })}
					>
						<span className="kb-avatar-picker__swatch" style={{ backgroundColor: `var(--kb-avatar-${color})` }} />
					</button>
				))}
			</div>
		</div>
	);
}

function step<T>(options: readonly T[], current: T, key: string): T | undefined {
	const by = key === "ArrowRight" || key === "ArrowDown" ? 1 : key === "ArrowLeft" || key === "ArrowUp" ? -1 : 0;
	if (by === 0) return undefined;
	const index = options.indexOf(current);
	return options[(index + by + options.length) % options.length];
}

function focusChecked(group: HTMLElement, change: () => void) {
	flushSync(change);
	group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
}

export function describeError(cause: unknown): string {
	if (cause instanceof ApiError && cause.code === "model_required")
		return "Connect an AI provider in Settings, or choose a model for new bots there, then try again.";
	if (cause instanceof ApiError) return cause.message;
	return "Something went wrong. Try again.";
}
