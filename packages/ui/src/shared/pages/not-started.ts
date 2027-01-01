import { ApiError } from "@heygofer/protocol";
import type { ToastMessage } from "../../primitives/Toast.tsx";

export function notStarted(error: unknown): ToastMessage {
	const gone = error instanceof ApiError && error.status === 404;
	return {
		text: "That did not start",
		detail:
			error instanceof Error && !gone
				? error.message
				: "What it starts is no longer there. Ask the bot about it in the chat.",
		tone: "error",
	};
}
