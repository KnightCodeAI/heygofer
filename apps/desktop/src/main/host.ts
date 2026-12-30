import { HOST_METHODS, type HostMethod, type TicketScope } from "../shared/host-protocol.ts";
import type { ComputerLink } from "./computer-link.ts";
import type { DesktopBots } from "./desktop-bots.ts";

export interface HostDeps {
	bots: DesktopBots;
	computerLink: ComputerLink;
}

const SCOPES: readonly TicketScope[] = ["socket", "screen", "api"];
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export async function handleHost(method: unknown, params: unknown, { bots, computerLink }: HostDeps): Promise<unknown> {
	if (typeof method !== "string" || !HOST_METHODS.includes(method as HostMethod)) throw new Error("Unknown host method");
	const input = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
	switch (method as HostMethod) {
		case "bots/status":
			return bots.status();
		case "bots/signIn":
			return bots.signIn();
		case "bots/signOut":
			await bots.signOut();
			return {};
		case "bots/ticket": {
			const scope = input.scope as TicketScope;
			if (!SCOPES.includes(scope)) throw new Error("Unknown ticket scope");
			return bots.ticket(scope);
		}
		case "bots/connectProvider": {
			const provider = input.provider;
			if (typeof provider !== "string" || !PROVIDER_ID.test(provider)) throw new Error("Unknown provider");
			return bots.connectProvider(provider);
		}
		case "bots/answerProvider": {
			const { provider, value } = input;
			if (typeof provider !== "string" || !PROVIDER_ID.test(provider)) throw new Error("Unknown provider");
			if (typeof value !== "string" || value.length > 4000) throw new Error("Unknown answer");
			return bots.answerProvider(provider, value);
		}
		case "bots/providerEnded": {
			const provider = input.provider;
			if (typeof provider !== "string" || !PROVIDER_ID.test(provider)) throw new Error("Unknown provider");
			await bots.providerEnded(provider);
			return {};
		}
		case "bots/cancelProvider": {
			const provider = input.provider;
			if (typeof provider !== "string" || !PROVIDER_ID.test(provider)) throw new Error("Unknown provider");
			bots.cancelProvider(provider);
			return {};
		}
		case "bots/computer":
			return { enabled: computerLink.onAtNextStart };
		case "bots/setComputer":
			if (input.enabled !== true) {
				computerLink.disable();
				return { enabled: false };
			}
			return { enabled: computerLink.enabled || (await computerLink.enable()) };
	}
}
