import net from "node:net";

const MARKED_PORT = 9;
const ANSWER_WITHIN_MS = 2_000;

export function firewallAnswers(gateway: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host: gateway, port: MARKED_PORT, timeout: ANSWER_WITHIN_MS });
		const done = (inPlace: boolean) => {
			socket.destroy();
			resolve(inPlace);
		};
		socket.once("connect", () => done(false));
		socket.once("timeout", () => done(false));
		socket.once("error", (error: NodeJS.ErrnoException) => done(error.code === "EHOSTUNREACH"));
	});
}
