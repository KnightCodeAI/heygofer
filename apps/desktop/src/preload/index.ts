import { contextBridge, ipcRenderer } from "electron";
import { HOST_CHANNEL, HOST_METHODS, type Host, type HostMethod } from "../shared/host-protocol.ts";

const host: Host = {
	call: (method, params) => {
		if (!HOST_METHODS.includes(method as HostMethod)) return Promise.reject(new Error("Unknown host method"));
		return ipcRenderer.invoke(HOST_CHANNEL, method, params).catch((error: Error) => {
			throw new Error(error.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, ""));
		});
	},
};

contextBridge.exposeInMainWorld("botsHost", host);
