import type { CatalogEntry } from "@heygofer/protocol";

export interface IntegrationTool {
	slug: string;
	name: string;
	description: string;
	toolkit: { slug: string };
	input_parameters: Record<string, unknown>;
	tags: string[];
	version: string;
}

export interface IntegrationTriggerType {
	slug: string;
	name: string;
	description: string;
	requiresConfig: boolean;
}

export interface IntegrationTriggerInstance {
	id: string;
	slug: string;
	connectedAccountId: string;
	disabled: boolean;
}

export interface IntegrationKeyField {
	name: string;
	label: string;
	secret: boolean;
}

export interface IntegrationProvider {
	catalog(): Promise<CatalogEntry[]>;
	connect(toolkit: string, userId: string, callbackUrl: string): Promise<{ connectionId: string; redirectUrl: string }>;
	keyFields(toolkit: string): Promise<IntegrationKeyField[]>;
	connectWithKey(
		toolkit: string,
		userId: string,
		key: string | Record<string, string>,
	): Promise<{ connectionId: string }>;
	connectionStatus(connectionId: string, signal?: AbortSignal): Promise<string>;
	deleteConnection(connectionId: string): Promise<boolean>;
	tools(toolkit: string, signal?: AbortSignal): Promise<IntegrationTool[]>;
	tool(slug: string, signal?: AbortSignal): Promise<IntegrationTool>;
	execute(
		tool: string,
		input: {
			connectionId: string;
			userId: string;
			args: Record<string, unknown>;
			version?: string;
			read?: boolean;
			signal?: AbortSignal;
		},
	): Promise<unknown>;
	upload?(input: {
		toolkit: string;
		tool: string;
		name: string;
		mimeType: string;
		bytes: Uint8Array;
	}): Promise<Record<string, unknown>>;
	triggerTypes(toolkit: string): Promise<IntegrationTriggerType[]>;
	triggerInstances(userId: string): Promise<IntegrationTriggerInstance[]>;
	upsertTrigger(slug: string, input: { connectedAccountId: string; userId: string }): Promise<string>;
	deleteTrigger(id: string): Promise<boolean>;
}
