export const OFFLINE =
	"The owner's computer is offline: the HeyGofer desktop app is closed, the computer is asleep, or the owner has not let bots use it.";

export const LOCAL_OFFLINE =
	"Your computer is not reachable: open the HeyGofer desktop app on the computer that runs this model, signed in to this account.";

export const LOCAL_BUSY = "the model is busy with a bot's turn";

export type ScreenAction =
	| { kind: "click"; x: number; y: number; button?: "left" | "right"; double?: boolean }
	| { kind: "type"; text: string }
	| { kind: "key"; key: string; modifiers?: ("ctrl" | "shift" | "alt" | "cmd")[] }
	| { kind: "scroll"; x: number; y: number; amount: number }
	| { kind: "wait"; ms: number };

export type ScreenRequest = { botId: string; session: string; actions: ScreenAction[]; keptOut: string[] };

export type ScreenResult =
	{ ok: true; screen: string; shown: string; image: string; tree?: string } | { ok: false; error: string; own?: true };

export type DesktopFrame =
	| { kind: "auth"; ticket: string; tls?: boolean }
	| { kind: "exec"; id: string; botId: string; session: string; command: string }
	| { kind: "exec-result"; id: string; output?: string; exitCode?: number; refused?: boolean; error?: string }
	| ({ kind: "screen"; id: string } & ScreenRequest)
	| { kind: "screen-result"; id: string; result: ScreenResult }
	| { kind: "proxy-open"; id: string; host: string; port: number; tls?: boolean }
	| { kind: "proxy-data"; id: string; data: string }
	| { kind: "proxy-close"; id: string; reason?: string };

export type ExecResult = { ok: true; output: string; exitCode: number } | { ok: false; error: string; own?: true };
