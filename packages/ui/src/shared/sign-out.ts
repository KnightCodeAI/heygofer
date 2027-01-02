import { signOut } from "../client/sign-out.ts";
import { UnsentMessages } from "../client/unsent.ts";
import { useDesktopHost } from "../framework/platform.ts";
import { useToast } from "../primitives/Toast.tsx";

export function useSignOut(): () => Promise<boolean> {
	const toast = useToast();
	const desktop = useDesktopHost();
	return async () => {
		try {
			if (desktop) {
				await desktop.signOut();
				new UnsentMessages().forget();
			} else await signOut();
			return true;
		} catch (cause) {
			toast({
				text: "You could not be signed out",
				detail: cause instanceof Error ? cause.message : undefined,
				tone: "error",
			});
			return false;
		}
	};
}
