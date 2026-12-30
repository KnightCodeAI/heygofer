import { ApiError } from "@heygofer/protocol";
import { useRef } from "react";
import { useSignedOut, useSocketErrors, useStore } from "../client/store.ts";
import { pageWindow, useEventListener } from "../framework/hooks.ts";
import { type ToastMessage, useToast } from "../primitives/Toast.tsx";

const REPEAT_MS = 5_000;
const SIGNED_OUT_MS = 20_000;

const MESSAGE_WAITS =
	"What you sent may not have arrived. Copy it before you sign in, and send it again if the chat does not have it.";
const IN_BOX =
	"Signing in empties your message boxes, in every chat. Copy the text first, and attach files again after.";
const lostText = ({ lost, neverSent }: { lost: readonly ("stop" | "retry")[]; neverSent: boolean }) =>
	`Your ${lost.map((type) => (type === "stop" ? "Stop" : "Retry")).join(" and ")} ${neverSent ? "did not go" : "may not have gone"} through`;

export function useUnhandledRefusals(): void {
	const store = useStore();
	const toast = useToast();
	const last = useRef({ text: "", at: 0 });
	const say = (message: ToastMessage) => {
		const text = `${message.text} ${message.detail}`;
		const now = performance.now();
		if (last.current.text === text && now - last.current.at < REPEAT_MS) return;
		last.current = { text, at: now };
		toast(message);
	};
	const refusedAt = useRef(-SIGNED_OUT_MS);
	const saySignedOut = (reason?: string) => {
		const { unsent } = store.socket;
		const again =
			unsent.lost.length > 0 &&
			`${lostText(unsent)}. Press ${unsent.lost.length > 1 ? "them" : "it"} again once you have signed in.`;
		const detail = [reason, unsent.message && MESSAGE_WAITS, store.desks.anyDraft && IN_BOX, again]
			.filter(Boolean)
			.join(" ");
		say({
			text: "You are signed out",
			detail: detail || "Sign in again to go on.",
			tone: "warning",
			action: { label: "Sign in", onAction: () => location.reload() },
		});
	};
	useSignedOut(() => saySignedOut());
	useSocketErrors((code) => {
		if (code === "failed") say({ text: "That did not work", detail: "Try again.", tone: "error" });
		if (code === "dropped") {
			const { unsent } = store.socket;
			say({
				text: lostText(unsent),
				detail:
					unsent.lost.length > 1
						? "If the buttons are still there, press them again."
						: "If the button is still there, press it again.",
				tone: "warning",
			});
		}
	});
	useEventListener<PromiseRejectionEvent>(pageWindow, "unhandledrejection", ({ reason }) => {
		if (!(reason instanceof ApiError)) return;
		if (reason.status === 401) {
			refusedAt.current = performance.now();
			saySignedOut();
		} else if (store.socket.signedOut || performance.now() - refusedAt.current < SIGNED_OUT_MS)
			saySignedOut(reason.message);
		else say({ text: "That did not work", detail: reason.message, tone: "error" });
	});
}
