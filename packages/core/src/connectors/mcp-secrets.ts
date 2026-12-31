import type { Credential } from "@knightcode/ai";
import type { McpOAuthState } from "@knightcode/mcp/oauth";

export interface ServerSecret {
	token?: string;
	clientSecret?: string;
	oauth?: McpOAuthState;
	signIn?: string;
	started?: string;
	finished?: string;
}

export function secretOf(credential: Credential | undefined): ServerSecret {
	const key = (credential as { key?: string } | undefined)?.key;
	if (!key) return {};
	try {
		const parsed = JSON.parse(key) as ServerSecret;
		if (parsed && typeof parsed === "object") return parsed;
	} catch {}
	return { token: key };
}

export function withStoredTokens(state: McpOAuthState, { oauth }: ServerSecret): McpOAuthState {
	const stored = oauth?.serverUrl === state.serverUrl ? oauth : undefined;
	return { ...state, tokens: stored?.tokens, tokensExpireAt: stored?.tokensExpireAt };
}

export const awaitsSignIn = ({ oauth, finished }: ServerSecret, state: string): boolean =>
	oauth !== undefined && (oauth.oauthState === state || finished === state);

export const sameSignIn = (stored: ServerSecret, began: ServerSecret): boolean =>
	stored.oauth !== undefined && stored.signIn === began.signIn && stored.started === began.started;

export const holdsRefresh = ({ oauth }: ServerSecret, spent: string | undefined): boolean =>
	spent !== undefined && oauth?.tokens?.refresh_token === spent;
