export {
	type DesktopFrame,
	type ExecResult,
	LOCAL_BUSY,
	LOCAL_OFFLINE,
	OFFLINE,
	type ScreenAction,
	type ScreenRequest,
	type ScreenResult,
} from "./frames.ts";
export { HttpResponseReader, requestBytes, type ResponseHandlers } from "./http-tunnel.ts";
export { BOT_TAG, ephemeralKey, joinScript, LOCAL_PROXY } from "./tailscale.ts";
