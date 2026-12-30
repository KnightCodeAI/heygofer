import { useToast } from "./Toast.tsx";

export function useCopy(): (text: string, elsewhere?: string) => Promise<boolean> {
	const toast = useToast();
	return async (text, elsewhere = "Select the text and copy it.") => {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			toast({ text: "Copying was blocked", detail: elsewhere, tone: "warning" });
			return false;
		}
	};
}
