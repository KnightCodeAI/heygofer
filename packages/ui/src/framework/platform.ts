import type { SignInState } from "@heygofer/protocol";
import { createContext, useContext } from "react";

export type Platform = "web" | "desktop";

export const PlatformContext = createContext<Platform>("web");

export const usePlatform = () => useContext(PlatformContext);

export interface DesktopHost {
	connectProvider(
		provider: string,
		ask: (question: NonNullable<SignInState["question"]>) => Promise<string>,
	): Promise<void>;
	computerAccess: { enabled(): Promise<boolean>; set(enabled: boolean): Promise<boolean> };
	openOnWeb(path: string): void;
	signOut(): Promise<void>;
}

export const DesktopHostContext = createContext<DesktopHost | undefined>(undefined);

export const useDesktopHost = () => useContext(DesktopHostContext);

export const PHONE_QUERY = "(width <= 639px)";
