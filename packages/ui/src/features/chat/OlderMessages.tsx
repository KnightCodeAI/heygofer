import { useState } from "react";
import type { Gap } from "../../client/older-messages.ts";
import { Button } from "../../primitives/Button.tsx";

export function OlderMessages({
	gap,
	finding,
	onLoad,
}: {
	gap: Gap;
	finding: boolean;
	onLoad: (gap: Gap) => Promise<void>;
}) {
	const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
	const busy = finding || state === "loading";
	const load = async () => {
		if (busy) return;
		setState("loading");
		setState(
			await onLoad(gap).then(
				() => "idle" as const,
				() => "failed" as const,
			),
		);
	};
	return (
		<div className="kb-older" data-ref="older-messages" data-gap={gap.page}>
			{state === "failed" && (
				<p className="kb-older__failed" role="alert">
					These messages did not load.
				</p>
			)}
			<Button variant="subtle" size="sm" aria-disabled={busy} onClick={() => void load()}>
				{busy
					? "Loading messages…"
					: state === "failed"
						? "Try again"
						: gap.between
							? "Show the messages in between"
							: "Show earlier messages"}
			</Button>
		</div>
	);
}
