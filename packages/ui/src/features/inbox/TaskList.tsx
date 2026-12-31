import type { Bot, Task } from "@heygofer/protocol";
import { useState } from "react";
import { formatDay } from "../../framework/time.ts";
import { Button } from "../../primitives/Button.tsx";
import { Input } from "../../primitives/Input.tsx";
import { INBOX, useStore } from "../../client/store.ts";
import { Checkbox } from "../../primitives/Checkbox.tsx";

export function TaskList({ tasks, bots }: { tasks: Task[]; bots: Bot[] }) {
	const store = useStore();
	const [title, setTitle] = useState("");
	const [adding, setAdding] = useState(false);
	const [failed, setFailed] = useState(false);
	const sorted = [...tasks].sort(
		(a, b) => Number(a.status === "done") - Number(b.status === "done") || (a.due ?? Infinity) - (b.due ?? Infinity),
	);
	const refresh = () => store.reload(INBOX);
	return (
		<section className="kb-inbox__group" aria-label="Tasks">
			<h2 className="kb-inbox__group-title">Tasks</h2>
			<ul className="kb-list">
				{sorted.map((task) => {
					const owner = bots.find((b) => b.id === task.ownerBotId);
					return (
						<li key={task.id} className="kb-task">
							<label className="kb-recipe__check">
								<Checkbox
									checked={task.status === "done"}
									onCheckedChange={(checked) =>
										void store.api.updateTask({ id: task.id, status: checked ? "done" : "open" }).then(refresh)
									}
								/>
								<span className={task.status === "done" ? "kb-open-work__done" : undefined}>
									{task.title}
									<span className="kb-list__meta">
										{" "}
										· {task.ownerBotId ? (owner?.name ?? "A bot") : "You"}
										{task.source === "open-work" ? " · open work" : ""}
										{task.due ? ` · due ${formatDay(task.due)}` : ""}
									</span>
								</span>
							</label>
						</li>
					);
				})}
			</ul>
			<form
				className="kb-tasks__add"
				onSubmit={(event) => {
					event.preventDefault();
					const trimmed = title.trim();
					if (!trimmed || adding) return;
					setAdding(true);
					setFailed(false);
					void store.api
						.createTask({ title: trimmed })
						.then(
							() => {
								setTitle("");
								refresh();
							},
							() => setFailed(true),
						)
						.finally(() => setAdding(false));
				}}
			>
				<Input
					aria-label="Add a task"
					placeholder="Add a task"
					readOnly={adding}
					value={title}
					onChange={(e) => setTitle(e.target.value)}
				/>
				<Button type="submit" size="sm" disabled={!title.trim() || adding}>
					{adding ? "Adding…" : "Add"}
				</Button>
			</form>
			{failed && (
				<p className="kb-settings__hint kb-set-error" role="alert">
					The task was not added. Try again.
				</p>
			)}
		</section>
	);
}
