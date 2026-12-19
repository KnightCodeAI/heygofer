import { useCallback, useState } from "react";
import { CircleAlert, CircleCheck, Info, X } from "../../primitives/icons/index.ts";
import type { ToastMessage } from "../../primitives/Toast.tsx";
import { useOffline } from "../../client/store.ts";
import { usePromise } from "../../framework/hooks.ts";
import { delay } from "../../framework/time.ts";

const NOTICE_MS = 5_000;
const OFFLINE_GRACE_MS = 1_500;

export type ChatNoticeMessage = ToastMessage;

export function useChatNotice() {
	const [notice, setNotice] = useState<ChatNoticeMessage & { at: number }>();
	const offline = useOffline(OFFLINE_GRACE_MS);
	const notify = useCallback((message: ChatNoticeMessage) => setNotice({ ...message, at: Date.now() }), []);
	usePromise(
		(signal) => delay(notice?.action ? NOTICE_MS * 2 : NOTICE_MS, signal).then(() => setNotice(undefined)),
		notice ? [notice] : null,
	);
	return { notice, offline, notify, dismiss: () => setNotice(undefined) };
}

export function ChatNotice({
	notice,
	offline,
	uploading,
	onDismiss,
}: {
	notice: ChatNoticeMessage | undefined;
	offline: boolean;
	uploading: readonly string[];
	onDismiss: () => void;
}) {
	const shown: ChatNoticeMessage | undefined = offline
		? { text: "Couldn't reach the server", detail: "Trying again. What you send goes once it's back.", tone: "warning" }
		: (notice ??
			(uploading.length > 0
				? {
						text: uploading.length === 1 ? `Sending ${uploading[0]}` : `Sending ${uploading.length} files`,
						tone: "info",
					}
				: undefined));
	if (!shown) return null;
	const tone = shown.tone ?? "info";
	return (
		<div
			className="kb-page-activity kb-page-activity--status kb-chat-notice"
			role={tone === "error" || tone === "warning" ? "alert" : "status"}
			data-ref="chat-notice"
			data-tone={tone}
		>
			<span className="kb-chat-notice__mark" aria-hidden>
				{tone === "success" ? (
					<CircleCheck size={16} />
				) : tone === "info" ? (
					<Info size={16} />
				) : (
					<CircleAlert size={16} />
				)}
			</span>
			<span className="kb-page-activity__text kb-chat-notice__text">
				<span className="kb-chat-notice__title">{shown.text}</span>
				{shown.detail && <span className="kb-chat-notice__detail">{shown.detail}</span>}
			</span>
			{shown.action && !offline && (
				<button type="button" className="kb-chat-notice__action" onClick={shown.action.onAction}>
					{shown.action.label}
				</button>
			)}
			{!offline && notice && (
				<button type="button" className="kb-chat-notice__close" aria-label="Dismiss" onClick={onDismiss}>
					<X size={14} />
				</button>
			)}
		</div>
	);
}
