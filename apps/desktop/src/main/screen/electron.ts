import { desktopCapturer, dialog, screen, shell, systemPreferences } from "electron";
import { linuxDriver } from "./linux.ts";
import { macosDriver } from "./macos.ts";
import type { Os, ScreenDeps } from "./screen.ts";
import { windowsDriver } from "./windows.ts";

const SETTINGS = "x-apple.systempreferences:com.apple.preference.security";

export function electronScreen(ask: ScreenDeps["ask"]): ScreenDeps {
	const os: Os = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
	const explained = new Set<string>();
	const explain = async (pane: string, title: string, detail: string) => {
		if (explained.has(pane)) return;
		explained.add(pane);
		const { response } = await dialog.showMessageBox({
			type: "info",
			buttons: ["Open System Settings", "Not now"],
			defaultId: 0,
			cancelId: 1,
			message: title,
			detail,
		});
		if (response === 0) await shell.openExternal(`${SETTINGS}?${pane}`);
	};
	const scale = () => screen.getPrimaryDisplay().scaleFactor;
	return {
		os,
		ask,
		ready: async (acting) => {
			if (os === "linux" && process.env.XDG_SESSION_TYPE === "wayland")
				return "The owner's computer runs a Wayland session; bots can use the screen there only in an X11 (Xorg) session for now.";
			if (os !== "macos") return undefined;
			if (systemPreferences.getMediaAccessStatus("screen") !== "granted") {
				await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => []);
				await explain(
					"Privacy_ScreenCapture",
					"Allow Screen Recording so bots can see your screen",
					"A bot asked to see your screen. macOS shows it to an app only after you turn on HeyGofer under Privacy & Security > Screen Recording. Bots see your main display only when they ask, and they stop before acting in terminals, system settings, password managers and apps you keep them out of. Quit and reopen the app after you turn it on.",
				);
				return "The owner has to allow Screen Recording for HeyGofer in their Mac's System Settings first; they were asked. Try again after they say they did.";
			}
			if (systemPreferences.isTrustedAccessibilityClient(false)) return undefined;
			if (!acting) return undefined;
			await explain(
				"Privacy_Accessibility",
				"Allow Accessibility so bots can click and type",
				"A bot asked to click and type on your screen. macOS lets an app do that only after you turn on HeyGofer under Privacy & Security > Accessibility. The same permission lets bots read the names of buttons and fields in the window in front. macOS may also ask to let the app control System Events, which is how it presses keys.",
			);
			systemPreferences.isTrustedAccessibilityClient(true);
			return "The owner has to allow Accessibility for HeyGofer in their Mac's System Settings before bots can click or type; they were asked. Try again after they say they did.";
		},
		display: () => {
			const { bounds, scaleFactor } = screen.getPrimaryDisplay();
			return {
				x: Math.round(bounds.x * scaleFactor),
				y: Math.round(bounds.y * scaleFactor),
				width: Math.round(bounds.width * scaleFactor),
				height: Math.round(bounds.height * scaleFactor),
			};
		},
		capture: async (width, height) => {
			const primary = String(screen.getPrimaryDisplay().id);
			const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width, height } });
			const source = sources.find((candidate) => candidate.display_id === primary) ?? sources[0];
			if (!source || source.thumbnail.isEmpty()) throw new Error("The screen could not be read.");
			const size = source.thumbnail.getSize();
			return { image: source.thumbnail.toJPEG(70).toString("base64"), ...size };
		},
		driver: () =>
			os === "windows"
				? windowsDriver()
				: os === "macos"
					? macosDriver(scale())
					: linuxDriver(),
	};
}
