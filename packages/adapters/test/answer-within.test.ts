import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DockerComputerProvider } from "../src/providers/computer/docker/index.ts";
import { E2BComputerProvider } from "../src/providers/computer/e2b/index.ts";
import { ComposioClient } from "../src/providers/integration/composio/index.ts";
import { StripeBilling } from "../src/providers/payment-wallet/stripe/index.ts";

describe("a service that takes the connection and never answers", () => {
	let server: Server;
	let url = "";

	beforeAll(async () => {
		server = createServer(() => undefined);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms / 300));
	});

	afterAll(async () => {
		vi.restoreAllMocks();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});

	it("is given up by every call for a deleted account, and is named", async () => {
		const stripe = new StripeBilling({ secretKey: "sk_test_silent", apiUrl: url });
		const composio = new ComposioClient({ apiKey: "ak_silent", baseUrl: url });
		const bridgeToken = async () => "bridge";
		const e2b = new E2BComputerProvider({
			apiKey: "e2b_silent",
			template: "t",
			apiUrl: url,
			bridgeToken,
			load: async () => ({ sandboxId: "sb_1" }),
			save: async () => undefined,
		});
		const docker = new DockerComputerProvider({ supervisorUrl: url, supervisorToken: "s", computer: "c", bridgeToken });
		const silent = [
			() => stripe.deleteCustomer("cus_1"),
			() => stripe.refund({ payment_intent: "pi_1" }, "a1"),
			() => stripe.invoicePayments("in_1"),
			() => composio.triggerInstances("a1"),
			() => composio.deleteTrigger("ti_1"),
			() => composio.deleteConnection("ca_1"),
			() => e2b.destroy("c"),
			() => docker.destroy("c"),
		];
		const said = await Promise.all(silent.map((ask) => ask().then(String, (error: Error) => error.message)));
		expect(said).toEqual([
			...Array(3).fill("Stripe did not answer within 30 seconds"),
			...Array(3).fill("Composio did not answer within 30 seconds"),
			"E2B did not answer within 60 seconds",
			"the computer supervisor did not answer within 60 seconds",
		]);
	}, 20_000);
});
