import type { NotificationChoices } from "@heygofer/protocol";
import { useState } from "react";
import { Toggle } from "../../primitives/Toggle.tsx";
import { devicePushOn, subscribeDevice, unsubscribeDevice } from "../../client/device-push.ts";
import { useResource, useStore } from "../../client/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "../../primitives/settings-parts.tsx";
import { usePromise } from "../../framework/hooks.ts";

const KINDS: { key: keyof NotificationChoices; title: string; hint: string }[] = [
	{ key: "needsYou", title: "When a bot needs you", hint: "Approvals, questions and sign-ins." },
	{ key: "replies", title: "Replies", hint: "A bot finished what you asked." },
	{ key: "routines", title: "Routines", hint: "A routine's report, or one paused after failing." },
	{ key: "prepared", title: "Prepared work", hint: "Something a bot got ready on its own." },
	{ key: "problems", title: "Problems", hint: "A bot stopped making progress." },
	{
		key: "previews",
		title: "Show what it's about",
		hint: "The first words of the reply or request, not only the bot's name.",
	},
];

function NotificationKinds() {
	const store = useStore();
	const { data } = useResource("notification-choices", (api) => api.getNotificationChoices({}));
	if (!data) return null;
	const save = (patch: Partial<NotificationChoices>) =>
		void store.api.updateNotificationChoices(patch).then(() => store.reload("notification-choices"));
	return (
		<SettingsCard>
			{KINDS.map((kind) => (
				<SettingsRow
					key={kind.key}
					title={kind.title}
					hint={kind.hint}
					control={
						<Toggle label={kind.title} checked={data[kind.key]} onCheckedChange={(on) => save({ [kind.key]: on })} />
					}
				/>
			))}
		</SettingsCard>
	);
}

type State = "unsupported" | "install" | "blocked" | "off" | "on";

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
	return "serviceWorker" in navigator ? navigator.serviceWorker.ready : undefined;
}

async function currentState(accountId: string): Promise<State> {
	const reg = await registration();
	if (!reg) return "unsupported";
	// Safari exposes push only to apps added to the home screen.
	if (!("PushManager" in window)) return "install";
	if (Notification.permission === "denied") return "blocked";
	return (await devicePushOn(reg, accountId)) ? "on" : "off";
}

const HINTS: Record<Exclude<State, "unsupported">, string> = {
	install: "Add HeyGofer to your Home Screen to get notifications.",
	blocked: "Notifications are blocked for this site in your browser's settings.",
	off: "Approvals, questions and replies, once you're away from every app.",
	on: "Approvals, questions and replies, once you're away from every app.",
};

export function DevicePush() {
	const store = useStore();
	const [chosen, setState] = useState<State>();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const accountId = account?.id;
	const initial = usePromise(() => currentState(accountId!), accountId ? [accountId] : null).data;
	const state = chosen ?? initial;
	const [failed, setFailed] = useState(false);
	const device = state !== undefined && state !== "unsupported";
	const turn = async (on: boolean) => {
		setFailed(false);
		try {
			const reg = await registration();
			if (!reg || !accountId) return;
			if (on) {
				const permission = await Notification.requestPermission();
				if (permission !== "granted") return setState(permission === "denied" ? "blocked" : "off");
				await subscribeDevice(store.api, reg, accountId);
			} else {
				const subscription = await reg.pushManager.getSubscription();
				if (subscription) await store.api.unsubscribePush({ endpoint: subscription.endpoint });
				await unsubscribeDevice(reg);
			}
			setState(await currentState(accountId));
		} catch {
			setFailed(true);
		}
	};
	return (
		<SettingsSection
			title="Notifications"
			hint="Sent once you are away from every app. Each bot's own setting still applies."
		>
			{device && (
				<SettingsCard>
					<SettingsRow
						title="Notifications on this device"
						hint={failed ? "This browser couldn't turn notifications on." : HINTS[state]}
						control={
							<Toggle
								label="Notifications on this device"
								checked={state === "on"}
								disabled={state === "install" || state === "blocked"}
								onCheckedChange={(on) => void turn(on)}
							/>
						}
					/>
				</SettingsCard>
			)}
			<NotificationKinds />
		</SettingsSection>
	);
}
