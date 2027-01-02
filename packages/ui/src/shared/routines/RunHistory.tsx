import type { Run } from "@heygofer/protocol";
import { formatDay } from "../../framework/time.ts";
import { ChevronRight } from "../../primitives/icons/index.ts";
import { useStore } from "../../client/store.ts";

const STATUS: Record<Run["status"], string> = {
	queued: "Queued",
	running: "Running",
	succeeded: "Done",
	failed: "Failed",
	stopped: "Stopped",
};

export function runCost(usd: number): string {
	if (usd === 0) return "no model cost";
	return usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`;
}

export function runDuration(run: Pick<Run, "startedAt" | "endedAt">, now = Date.now()): string {
	const seconds = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function RunHistory({
	runs,
	label,
	onChange,
	onOpen,
}: {
	runs: Run[];
	label?: (run: Run) => string;
	onChange: () => void;
	onOpen?: (run: Run) => void;
}) {
	const store = useStore();
	if (runs.length === 0) return <p className="kb-settings__hint">No runs yet.</p>;
	return (
		<ul className="kb-runs" aria-label="Runs">
			{runs.map((run) => (
				<li key={run.id} className="kb-runs__item" data-status={run.status}>
					<span className="kb-runs__dot" aria-hidden />
					<div className="kb-runs__main">
						{(() => {
							const title = (
								<>
									{label ? `${label(run)} · ` : ""}
									{run.title}
									{run.late && <span className="kb-runs__late"> · late</span>}
								</>
							);
							return onOpen ? (
								<button type="button" className="kb-runs__title kb-runs__open" onClick={() => onOpen(run)}>
									{title}
								</button>
							) : (
								<span className="kb-runs__title">{title}</span>
							);
						})()}
						<span className="kb-runs__meta">
							{STATUS[run.status]} · {formatDay(run.startedAt)} · {runDuration(run)}
							{run.costUsd !== undefined && ` · ${runCost(run.costUsd)}`}
						</span>
						{run.summary && <span className="kb-runs__summary">{run.summary}</span>}
						{run.status === "failed" && onOpen && (
							<span className="kb-runs__open-hint">Open the chat to see what went wrong.</span>
						)}
					</div>
					{onOpen && <ChevronRight size={14} className="kb-runs__chevron" aria-hidden />}
					{(run.status === "running" || run.status === "queued") && (
						<button
							type="button"
							className="kb-pill"
							onClick={() => void store.api.stopRun({ id: run.id }).then(onChange)}
						>
							Stop
						</button>
					)}
				</li>
			))}
		</ul>
	);
}
