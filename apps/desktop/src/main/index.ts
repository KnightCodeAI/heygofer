import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	app,
	BrowserWindow,
	clipboard,
	dialog,
	ipcMain,
	Menu,
	type MenuItemConstructorOptions,
	net,
	protocol,
	safeStorage,
	shell,
} from "electron";
import { HOST_CHANNEL } from "../shared/host-protocol.ts";
import { DesktopBots, isBotsSignInLink } from "./desktop-bots.ts";
import { handleHost } from "./host.ts";
import { electronScreen } from "./screen/electron.ts";
import { askForServer } from "./server-window.ts";
import { HOSTED_ORIGIN, saveServer, serverOrigin } from "./server.ts";
import { squirrelEvent } from "./squirrel.ts";
import { RELEASES_FEED, Updates } from "./updates.ts";

if (process.env.BOTS_DESKTOP_USER_DATA) app.setPath("userData", resolve(process.env.BOTS_DESKTOP_USER_DATA));

const ORIGIN = "app://desktop";
const LINK_SCHEME = "heygofer";
const RENDERER_DIR = resolve(__dirname, "renderer");
const DEV_URL = process.env.BOTS_DESKTOP_DEV_URL;
const BOTS_ORIGIN = serverOrigin(process.env, app.getPath("userData"));
const SOCKETS = BOTS_ORIGIN.replace(/^http/, "ws");
const CSP = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	`img-src 'self' data: blob: ${BOTS_ORIGIN}`,
	"font-src 'self' data:",
	`connect-src 'self' ${BOTS_ORIGIN} ${SOCKETS}`,
	`frame-src ${BOTS_ORIGIN} https://sandbox-${new URL(BOTS_ORIGIN).host}`,
	"worker-src 'self' blob:",
].join("; ");

protocol.registerSchemesAsPrivileged([
	{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const installing = squirrelEvent(LINK_SCHEME);
const updates = new Updates(process.env.HEYGOFER_UPDATE_URL || RELEASES_FEED);
if (!installing && !app.requestSingleInstanceLock()) app.quit();

// The browser's sign-in link opens this app. In development the app runs as `electron <dir>`, so the link names both.
if (!installing) {
	if (process.defaultApp && process.argv[1])
		app.setAsDefaultProtocolClient(LINK_SCHEME, process.execPath, [resolve(process.argv[1])]);
	else app.setAsDefaultProtocolClient(LINK_SCHEME);
}

let window: BrowserWindow | undefined;

const bots = new DesktopBots({
	dir: app.getPath("userData"),
	keychain: safeStorage,
	origin: BOTS_ORIGIN,
	openExternal: (url) => shell.openExternal(url),
	showCode: (code) => {
		clipboard.writeText(code);
		void dialog.showMessageBox({
			message: `Enter this code in your browser: ${code}`,
			detail: "It is on your clipboard.",
		});
	},
});

const computerLink = bots.computerLink({
	home: app.getPath("home"),
	confirm: async (message, signal) =>
		(
			await dialog.showMessageBox({
				type: "warning",
				buttons: ["Let bots use this computer", "Cancel"],
				defaultId: 1,
				cancelId: 1,
				message: "Let bots use this computer?",
				detail: message,
				signal,
			})
		).response === 0,
	ask: async ({ botId, command }, signal) => {
		const { response } = await dialog.showMessageBox({
			type: "question",
			buttons: ["Allow", "Allow on this computer", "Deny"],
			defaultId: 2,
			cancelId: 2,
			message: "A bot wants to run a command on this computer",
			detail: `${botId}:\n\n${command}`,
			signal,
		});
		return response === 0 ? "allow" : response === 1 ? "allow-on-this-computer" : "deny";
	},
	screen: electronScreen(async ({ botId }, signal) => {
		const { response } = await dialog.showMessageBox({
			type: "question",
			buttons: ["Allow", "Allow on this computer", "Deny"],
			defaultId: 2,
			cancelId: 2,
			message: "A bot wants to see and use your screen",
			detail: `${botId}:

It sees your main display and can click and type there. It stops before acting in terminals, system settings and security prompts, password managers, crypto wallets, this app and the apps you keep bots out of; in browsers and code editors it only looks and scrolls.`,
			signal,
		});
		return response === 0 ? "allow" : response === 1 ? "allow-on-this-computer" : "deny";
	}),
});

function openLink(url: string): void {
	if (isBotsSignInLink(url))
		void bots.complete(url).then((signedIn) => {
			if (signedIn) window?.webContents.reload();
		});
	if (window) {
		if (window.isMinimized()) window.restore();
		window.focus();
	}
}

app.on("second-instance", (_event, argv) => {
	const link = argv.find((arg) => arg.startsWith(`${LINK_SCHEME}://`));
	if (link) openLink(link);
	else window?.focus();
});
app.on("open-url", (event, url) => {
	event.preventDefault();
	openLink(url);
});

async function serveRenderer(request: Request): Promise<Response> {
	const url = new URL(request.url);
	if (url.host !== "desktop") return new Response(null, { status: 404 });
	if (url.pathname.startsWith("/api/")) return bots.file(url.pathname);
	const relative = normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, "");
	let file = join(RENDERER_DIR, relative);
	if (file !== RENDERER_DIR && !file.startsWith(RENDERER_DIR + sep)) return new Response(null, { status: 403 });
	if (!existsSync(file) || statSync(file).isDirectory()) file = join(RENDERER_DIR, "index.html");
	const response = await net.fetch(pathToFileURL(file).toString());
	const headers = new Headers(response.headers);
	if (file.endsWith(".html")) headers.set("content-security-policy", CSP);
	return new Response(response.body, { status: response.status, headers });
}

function fromRenderer(frameUrl: string | undefined): boolean {
	if (!frameUrl) return false;
	const url = new URL(frameUrl);
	// A URL's `origin` is "null" for a custom scheme such as app://, so the scheme and host are compared.
	if (`${url.protocol}//${url.host}` === ORIGIN) return true;
	return DEV_URL !== undefined && url.origin === new URL(DEV_URL).origin;
}

function createWindow(): void {
	window = new BrowserWindow({
		width: 1280,
		height: 840,
		minWidth: 900,
		minHeight: 600,
		title: "HeyGofer",
		show: false,
		backgroundColor: "#121212",
		webPreferences: {
			preload: join(__dirname, "preload.cjs"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
		},
	});
	window.once("ready-to-show", () => window?.show());
	window.on("closed", () => {
		window = undefined;
	});
	const contents = window.webContents;
	contents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//.test(url)) void shell.openExternal(url);
		return { action: "deny" };
	});
	contents.on("will-navigate", (event, url) => {
		if (fromRenderer(url)) return;
		event.preventDefault();
		if (/^https?:\/\//.test(url)) void shell.openExternal(url);
	});
	void window.loadURL(DEV_URL ?? `${ORIGIN}/`);
}

async function signOut(refused: string): Promise<boolean> {
	try {
		await bots.signOut();
		return true;
	} catch (error) {
		dialog.showErrorBox(refused, error instanceof Error ? error.message : String(error));
		return false;
	}
}

async function changeServer(): Promise<void> {
	const chosen = await askForServer(window, BOTS_ORIGIN, HOSTED_ORIGIN);
	if (!chosen || chosen === BOTS_ORIGIN) return;
	if (!(await signOut("The server was not changed"))) return window?.webContents.reload();
	computerLink.saveOff();
	try {
		saveServer(app.getPath("userData"), chosen);
	} catch (error) {
		console.error("change server: the new address was not saved", error);
		dialog.showErrorBox(
			"The server was not changed",
			"You are signed out, but the new address could not be saved on this computer. Try again in a moment.",
		);
		return window?.webContents.reload();
	}
	app.relaunch();
	app.exit(0);
}

function buildMenu(): void {
	const template: MenuItemConstructorOptions[] = [
		...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
		{ role: "fileMenu" },
		{ role: "editMenu" },
		{
			label: "View",
			submenu: [
				{ role: "reload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{
			label: "Account",
			submenu: [
				{ label: `Server: ${new URL(BOTS_ORIGIN).host}`, enabled: false },
				{
					label: "Check for Updates…",
					visible: updates.state !== "unsupported",
					click: () => updates.check(true),
				},
				{
					label: "Change server…",
					enabled: !process.env.HEYGOFER_ORIGIN,
					click: () => void changeServer(),
				},
				{ type: "separator" },
				{
					label: "Sign out",
					click: () => void signOut("You could not be signed out").then(() => window?.webContents.reload()),
				},
			],
		},
		{ role: "windowMenu" },
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle(HOST_CHANNEL, (event, method: unknown, params: unknown) => {
	if (!fromRenderer(event.senderFrame?.url)) throw new Error("Not from the app's window");
	return handleHost(method, params, { bots, computerLink });
});

app.whenReady().then(() => {
	if (installing) return;
	protocol.handle("app", serveRenderer);
	buildMenu();
	createWindow();
	void computerLink.start().catch((error: unknown) => console.error("bots computer link", error));
	updates.start();
	// Windows and Linux pass the link that launched the app as an argument.
	const link = process.argv.find((arg) => arg.startsWith(`${LINK_SCHEME}://`));
	if (link) openLink(link);
});

app.on("activate", () => {
	if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("before-quit", () => computerLink.saveOff());

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
