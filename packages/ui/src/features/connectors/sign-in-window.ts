import { lateWindow, type Opened } from "../../framework/late-window.ts";

const openPopup = (url: string): Opened | null => window.open(url, "_blank", "popup");

export const signInWindow = (open: (url: string) => Opened | null = openPopup) => lateWindow(open);
