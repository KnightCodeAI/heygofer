import type { Template } from "@heygofer/protocol";
import { ArrowDownToLine, ChevronRight } from "../../primitives/icons/index.ts";
import { BotAvatarView } from "../../primitives/avatar/BotAvatarView.tsx";
import { StarBadge } from "../../primitives/avatar/StarBadge.tsx";
import { NotLoaded } from "../../primitives/settings-parts.tsx";
import { useResource } from "../../client/store.ts";
import { TEMPLATE_AREAS } from "@heygofer/protocol/templates";

export function Templates({ onPick, onImport }: { onPick: (template: Template) => void; onImport: () => void }) {
	const { data, error, reload } = useResource("templates", (api) => api.listTemplates({}));
	const templates = data?.templates ?? [];
	const areas = [...TEMPLATE_AREAS, ...new Set(templates.map((t) => t.area))].filter(
		(area, i, all) => all.indexOf(area) === i,
	);
	return (
		<div className="kb-dialog__body kb-create__body kb-templates">
			<button type="button" className="kb-templates__import" onClick={onImport}>
				<span className="kb-templates__import-icon" aria-hidden>
					<ArrowDownToLine size={16} strokeWidth={1.75} />
				</span>
				<span className="kb-templates__text">
					<span className="kb-templates__name">Import an agent</span>
					<span className="kb-templates__description">Bring a bot over from another app</span>
				</span>
				<ChevronRight size={14} className="kb-templates__chevron" aria-hidden />
			</button>
			<NotLoaded error={data ? undefined : error} onRetry={reload} what="the templates" />
			{areas.map((area) => {
				const inArea = templates.filter((t) => t.area === area);
				if (inArea.length === 0) return null;
				return (
					<section key={area} className="kb-templates__area" aria-labelledby={`area-${area}`}>
						<h3 className="kb-templates__heading" id={`area-${area}`}>
							{area}
						</h3>
						<ul className="kb-templates__list">
							{inArea.map((template) => (
								<li key={template.id}>
									<button type="button" className="kb-templates__item" onClick={() => onPick(template)}>
										<span className="kb-templates__avatar" data-avatar-box="">
											<BotAvatarView shape={template.avatar.shape} color={template.avatar.color} size={32} />
											<StarBadge of={template} />
										</span>
										<span className="kb-templates__text">
											<span className="kb-templates__name">{template.name}</span>
											<span className="kb-templates__description">{template.description}</span>
										</span>
									</button>
								</li>
							))}
						</ul>
					</section>
				);
			})}
		</div>
	);
}
