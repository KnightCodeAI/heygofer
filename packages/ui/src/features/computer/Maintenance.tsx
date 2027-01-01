import type { Bot, ComputerState, SignIn } from "@heygofer/protocol";
import {
	FileCode2,
	KeyRound,
	MoreHorizontal,
	Power,
	RefreshCw,
	RotateCcw,
	Wrench,
} from "../../primitives/icons/index.ts";
import { useRef, useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Textarea } from "../../primitives/Input.tsx";
import { Menu, MenuItem, MenuSeparator } from "../../primitives/Menu.tsx";
import { computerKey, useStore } from "../../client/store.ts";
import { formatDay, formatTime } from "../../framework/time.ts";
import { useDerivedState } from "../../framework/hooks.ts";

type Action = NonNullable<ComputerState["job"]>["action"];

export function Maintenance({
	computer,
	bot,
	confirmReset,
	setConfirmReset,
}: {
	computer: ComputerState | undefined;
	bot: Bot;
	confirmReset: boolean;
	setConfirmReset: (open: boolean) => void;
}) {
	const store = useStore();
	const scope = bot.privateComputer ? { botId: bot.id } : {};
	const [script, setScript] = useState<string>();
	const [signIns, setSignIns] = useState<SignIn[]>();
	const more = useRef<HTMLButtonElement>(null);
	const busy = computer?.status === "maintenance";
	const run = async (action: Action, giveUpSaves = false) => {
		const next = await store.api.runMaintenance({ action, ...(giveUpSaves ? { giveUpSaves } : {}), ...scope });
		store.set<ComputerState>(computerKey(bot), (current) => (current?.job ? current : next));
	};
	return (
		<>
			<Menu
				label="More computer actions"
				align="end"
				trigger={
					<button
						ref={more}
						type="button"
						className="kb-screen__tool"
						aria-label="More computer actions"
						title="More computer actions"
					>
						<MoreHorizontal size={16} strokeWidth={1.75} />
					</button>
				}
			>
				<MenuItem icon={<Power size={14} />} disabled={busy} onSelect={() => void run("stop")}>
					Stop computer
				</MenuItem>
				<MenuItem icon={<RefreshCw size={14} />} disabled={busy} onSelect={() => void run("update")}>
					Update computer
				</MenuItem>
				<MenuItem icon={<Wrench size={14} />} disabled={busy} onSelect={() => void run("recover")}>
					Recover computer
				</MenuItem>
				<MenuItem icon={<RotateCcw size={14} />} disabled={busy} onSelect={() => setConfirmReset(true)}>
					Reset computer
				</MenuItem>
				<MenuSeparator />
				<MenuItem
					icon={<FileCode2 size={14} />}
					onSelect={() => void store.api.getSetupScript(scope).then((result) => setScript(result.script))}
				>
					Setup script
				</MenuItem>
				<MenuItem
					icon={<KeyRound size={14} />}
					onSelect={() => void store.api.listSignIns({ botId: bot.id }).then((result) => setSignIns(result.sites))}
				>
					Signed-in sites
				</MenuItem>
			</Menu>
			{confirmReset && (
				<ResetComputer
					computer={computer}
					focusAfter={() => document.querySelector<HTMLElement>(".kb-computer-full") ?? more.current}
					onReset={() => void run("reset", computer?.saveUnreadable)}
					onClose={() => setConfirmReset(false)}
				/>
			)}
			{script !== undefined && <SetupScript initial={script} onClose={() => setScript(undefined)} />}
			{signIns !== undefined && <SignedIn bot={bot} initial={signIns} onClose={() => setSignIns(undefined)} />}
		</>
	);
}

function ResetComputer({
	computer,
	focusAfter,
	onReset,
	onClose,
}: {
	computer: ComputerState | undefined;
	focusAfter: () => HTMLElement | null;
	onReset: () => void;
	onClose: () => void;
}) {
	const pressed = useRef(false);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Reset computer?"
			width={420}
			focusNext={() => (pressed.current ? (focusAfter() ?? undefined) : undefined)}
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="primary"
						onClick={() => {
							pressed.current = true;
							onClose();
							onReset();
						}}
					>
						Reset
					</Button>
				</>
			}
		>
			<p className="kb-dialog__body kb-dialog__text">
				{computer?.saveUnreadable
					? "The computer goes back to the newest save that can be read, or starts empty when there is none. Work since that save is lost."
					: `The computer goes back to its last save${computer?.lastSavedAt ? ` (${formatDay(computer.lastSavedAt)} ${formatTime(computer.lastSavedAt)})` : ""}. Anything changed since then is lost.`}
			</p>
		</Dialog>
	);
}

function SetupScript({ initial, onClose }: { initial: string; onClose: () => void }) {
	const store = useStore();
	const [text, setText] = useDerivedState(initial);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Setup script"
			width={520}
			footer={
				<>
					<Button variant="secondary" onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" onClick={() => void store.api.putSetupScript({ script: text }).then(onClose)}>
						Save
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-settings__hint">
					Runs on every fresh computer and every rebuild, for system packages that saves do not keep.
				</p>
				<Textarea
					aria-label="Setup script"
					className="kb-code"
					rows={10}
					value={text}
					spellCheck={false}
					onChange={(e) => setText(e.target.value)}
				/>
			</div>
		</Dialog>
	);
}

function SignedIn({ bot, initial, onClose }: { bot: Bot; initial: SignIn[]; onClose: () => void }) {
	const store = useStore();
	const [sites, setSites] = useDerivedState(initial);
	const [busy, setBusy] = useState<string>();
	const [problem, setProblem] = useState<{ site: string; text: string }>();
	const signOut = async (site: string) => {
		setBusy(site);
		setProblem(undefined);
		try {
			setSites((await store.api.signOutSite({ botId: bot.id, site })).sites);
		} catch (error) {
			setProblem({ site, text: error instanceof Error ? error.message : "It could not be signed out." });
		} finally {
			setBusy(undefined);
		}
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Signed-in sites"
			width={480}
			footer={
				<Button variant="secondary" onClick={onClose}>
					Done
				</Button>
			}
		>
			<div className="kb-dialog__body kb-settings">
				<p className="kb-settings__hint">
					Sites {bot.name}'s browser may still be signed in to: ones it filled a saved login on, ones where it typed a
					password itself, and ones where you took over its screen. Signing out removes that site's cookies and stored
					data from its browser.
				</p>
				{sites.length === 0 ? (
					<p className="kb-settings__hint">No sign-ins yet.</p>
				) : (
					<ul className="kb-sign-ins" aria-label="Signed-in sites">
						{sites.map((one) => (
							<li key={one.site} className="kb-sign-ins__row">
								<div className="kb-sign-ins__copy">
									<span className="kb-sign-ins__site">{one.site}</span>
									<span className="kb-settings__hint">
										{one.how === "owner"
											? "You took over its screen"
											: one.how === "typed"
												? "It typed a password"
												: "Signed in with a saved login"}{" "}
										· {formatDay(one.at)}
									</span>
									{problem?.site === one.site && (
										<span className="kb-sign-ins__problem" role="alert">
											{problem.text}
										</span>
									)}
								</div>
								<Button
									variant="secondary"
									size="sm"
									disabled={busy !== undefined}
									aria-label={`Sign out of ${one.site}`}
									onClick={() => void signOut(one.site)}
								>
									{busy === one.site ? "Signing out…" : "Sign out"}
								</Button>
							</li>
						))}
					</ul>
				)}
			</div>
		</Dialog>
	);
}
