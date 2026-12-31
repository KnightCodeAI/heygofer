import type { Approval, Card, Entry, PreparedWork, SkillDraft } from "@heygofer/protocol";
import type { ReactNode } from "react";
import type { ApprovalDecision } from "../client/spend.ts";

export type CardEntry = Extract<Entry, { kind: "card" }>;

export type SecretAnswer = { value?: string; username?: string; once?: boolean; savedId?: string; myself?: boolean };

export interface PreparedActions {
	load(id: string): Promise<PreparedWork>;
	control(
		id: string,
		action: "dismiss" | "handled" | "useful" | "not_useful" | "snooze",
		minutes?: number,
	): Promise<PreparedWork>;
}

export interface CardActions {
	answer: (entryId: string, value: string) => void;
	connectApp: (appId: string) => void;
	answerApproval: (approval: Approval, decision: ApprovalDecision) => Promise<void>;
	botName: (botId: string) => string;
	openApprovalSettings: () => void;
	takeControl: (entryId: string) => void;
	openComputer: () => void;
	prepared: PreparedActions;
	undoSettings: (entryId: string) => void;
	saveSkillDraft: (entryId: string, draft: SkillDraft) => void;
	discardSkillDraft: (entryId: string) => void;
	testSkillDraft: (draft: SkillDraft) => void;
	addDraftToRoutine: (draft: SkillDraft) => void;
	answerSecret: (entryId: string, answer: SecretAnswer | undefined) => Promise<void>;
	runSetup: (skill: string) => void;
	appAction: (entryId: string, action: { name: string; arguments: Record<string, unknown> }) => Promise<void>;
	panelUrl: (entryId: string) => Promise<{ url: string }>;
}

export type CardProps<T extends Card["type"] = Card["type"]> = {
	entry: CardEntry;
	card: Extract<Card, { type: T }>;
	actions: CardActions;
	updatedBelow?: boolean;
};

export type FeatureCards = { [T in Card["type"]]?: (props: CardProps<T>) => ReactNode };
