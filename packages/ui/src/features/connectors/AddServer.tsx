import type { ServerAuth } from "@heygofer/protocol";
import { CircleAlert, CircleCheck, KeyRound } from "../../primitives/icons/index.ts";
import { StatusBadge } from "../../primitives/Feedback.tsx";
import { useState } from "react";
import { Button } from "../../primitives/Button.tsx";
import { DiscardChanges } from "../../primitives/Confirm.tsx";
import { Dialog } from "../../primitives/Dialog.tsx";
import { Input } from "../../primitives/Input.tsx";
import { ClientIdFields, type ServerClient } from "./ClientIdFields.tsx";
import { Select } from "../../primitives/Select.tsx";
import { navigate } from "../../framework/routes.ts";
import { answerInTime, useStore } from "../../client/store.ts";

type Kind = ServerAuth["kind"];

const SIGN_INS: { value: Kind; label: string }[] = [
	{ value: "none", label: "No sign-in" },
	{ value: "oauth", label: "Sign in on the server's page (OAuth)" },
	{ value: "token", label: "API token" },
	{ value: "header", label: "A named header" },
];

type Result =
	| { state: "idle" }
	| { state: "testing" }
	| { state: "ok"; tools: string[] }
	| { state: "signin"; text: string }
	| { state: "failed"; text: string };

export function toolSummary(tools: string[]): string {
	if (tools.length === 0) return "It has no tools yet.";
	const shown = tools.slice(0, 3).join(", ");
	return tools.length > 3 ? `${shown} and ${tools.length - 3} more` : shown;
}

type RegistryPick = { name: string; title: string; description: string; url: string };

type ServerKind = "mcp" | "openapi" | "graphql";
const KINDS: { value: ServerKind; label: string }[] = [
	{ value: "mcp", label: "MCP server" },
	{ value: "openapi", label: "API with an OpenAPI document" },
	{ value: "graphql", label: "GraphQL API" },
];

export function AddServer({ onClose }: { onClose: () => void }) {
	const store = useStore();
	const [type, setType] = useState<ServerKind>("mcp");
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [kind, setKind] = useState<Kind>("none");
	const [token, setToken] = useState("");
	const [header, setHeader] = useState("");
	const [client, setClient] = useState<ServerClient>({ id: "", secret: "" });
	const [result, setResult] = useState<Result>({ state: "idle" });
	const [saving, setSaving] = useState(false);
	const [leaving, setLeaving] = useState(false);
	const typed = [name, url, token, header, client.id, client.secret].some((text) => text.trim());
	const [find, setFind] = useState("");
	const [found, setFound] = useState<
		| { state: "idle" }
		| { state: "looking" }
		| { state: "done"; servers: RegistryPick[] }
		| { state: "failed"; text: string }
	>({ state: "idle" });
	const search = async () => {
		setFound({ state: "looking" });
		try {
			setFound({ state: "done", servers: (await store.api.searchServerRegistry({ q: find.trim() })).servers });
		} catch (cause) {
			setFound({
				state: "failed",
				text: cause instanceof Error ? cause.message : "The registry could not be searched.",
			});
		}
	};

	const address = url.trim();
	const https = /^https:\/\/[^\s/]+/.test(address) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(address);
	const auth: ServerAuth = {
		kind,
		...(kind === "token" || kind === "header" ? { token } : {}),
		...(kind === "header" ? { header: header.trim() } : {}),
		...(kind === "oauth" && client.id.trim() ? { clientId: client.id.trim() } : {}),
		...(kind === "oauth" && client.secret ? { clientSecret: client.secret } : {}),
	};
	const complete =
		https &&
		(kind === "none" || kind === "oauth" || (token.trim() !== "" && (kind !== "header" || header.trim() !== "")));
	const edit =
		<T,>(set: (value: T) => void) =>
		(value: T) => {
			set(value);
			setResult({ state: "idle" });
		};

	const test = async () => {
		setResult({ state: "testing" });
		try {
			const tested = await store.api.testServer({ url: address, auth, kind: type });
			if (tested.ok && tested.needsSignIn)
				setResult({ state: "signin", text: "The server is there. You sign in on its page after adding it." });
			else if (tested.ok) setResult({ state: "ok", tools: tested.tools });
			else if (tested.needsSignIn && kind === "none") {
				setKind("oauth");
				setResult({
					state: "signin",
					text: "This server needs a sign-in. OAuth is selected; use a token if it gave you one.",
				});
			} else setResult({ state: "failed", text: tested.error ?? "The server did not answer." });
		} catch (cause) {
			setResult({ state: "failed", text: cause instanceof Error ? cause.message : "The server did not answer." });
		}
	};

	const add = async () => {
		setSaving(true);
		try {
			const entry = await answerInTime(
				store.api.addCustomServer({
					name: name.trim() || new URL(address).host,
					url: address,
					auth,
					kind: type,
				}),
				() => store.reload("catalog"),
			);
			store.reload("catalog");
			navigate(`/connectors/${encodeURIComponent(entry.id)}${kind === "oauth" ? "?connect=1" : ""}`);
			onClose();
		} catch (cause) {
			setResult({ state: "failed", text: cause instanceof Error ? cause.message : "Could not add the server." });
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !saving && (typed ? setLeaving(true) : onClose())}
			title="Add your own server"
			width={480}
			dataRef="add-server"
			footer={
				<>
					<Button
						variant="secondary"
						className="kb-add-server__test"
						disabled={!complete || result.state === "testing" || saving}
						onClick={() => void test()}
					>
						Test connection
					</Button>
					<Button variant="secondary" disabled={saving} onClick={onClose}>
						Cancel
					</Button>
					<Button variant="primary" disabled={!complete || saving} onClick={() => void add()}>
						{saving ? "Adding…" : "Add server"}
					</Button>
				</>
			}
		>
			<div className="kb-dialog__body kb-settings kb-add-server">
				<p className="kb-settings__hint">
					Any remote MCP server, any API with an OpenAPI document, or a GraphQL API, reachable over https. Your bots use
					its tools under the permissions you set.
				</p>
				<div className="kb-settings__field">
					<span className="kb-settings__label">Type</span>
					<Select
						label="Type"
						value={type}
						onValueChange={(next) => {
							edit(setType)(next as ServerKind);
							if (next !== "mcp" && kind === "oauth") setKind("none");
						}}
						options={KINDS}
					/>
				</div>
				{type === "mcp" && (
					<div className="kb-settings__field">
						<span className="kb-settings__label">Find a server</span>
						<form
							className="kb-set-inline"
							onSubmit={(event) => {
								event.preventDefault();
								if (find.trim().length >= 2) void search();
							}}
						>
							<Input
								aria-label="Search the MCP registry"
								placeholder="Search the public MCP registry, such as linear"
								maxLength={100}
								value={find}
								onChange={(e) => setFind(e.target.value)}
							/>
							<Button
								variant="subtle"
								size="sm"
								type="submit"
								disabled={find.trim().length < 2 || found.state === "looking"}
							>
								Find
							</Button>
						</form>
						{found.state === "looking" && <span className="kb-settings__hint">Searching the registry…</span>}
						{found.state === "failed" && <span className="kb-settings__hint">{found.text}</span>}
						{found.state === "done" &&
							(found.servers.length === 0 ? (
								<span className="kb-settings__hint">No server there you can add by address. Try other words.</span>
							) : (
								<ul className="kb-registry" aria-label="Servers the registry lists">
									{found.servers.map((server) => (
										<li key={server.url}>
											<button
												type="button"
												onClick={() => {
													edit(setUrl)(server.url);
													setName(server.title);
													setFound({ state: "idle" });
												}}
											>
												<span className="kb-registry__title">{server.title}</span>
												<span className="kb-registry__meta">{server.description || server.name}</span>
												<span className="kb-registry__meta">{server.url}</span>
											</button>
										</li>
									))}
								</ul>
							))}
					</div>
				)}
				<label className="kb-settings__field">
					<span className="kb-settings__label">Address</span>
					<Input
						aria-label="Server address"
						placeholder={
							type === "openapi"
								? "https://api.example.com/openapi.json"
								: type === "graphql"
									? "https://api.example.com/graphql"
									: "https://mcp.example.com/mcp"
						}
						inputMode="url"
						autoComplete="off"
						spellCheck={false}
						value={url}
						onChange={(e) => edit(setUrl)(e.target.value)}
					/>
					{address !== "" && !https && <span className="kb-settings__hint">The address starts with https://</span>}
				</label>
				<label className="kb-settings__field">
					<span className="kb-settings__label">Name</span>
					<Input
						aria-label="Server name"
						placeholder={https ? new URL(address).host : "What your bots call it"}
						maxLength={60}
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
				</label>
				<div className="kb-settings__field">
					<span className="kb-settings__label">Sign-in</span>
					<Select
						label="Sign-in"
						value={kind}
						onValueChange={(next) => edit(setKind)(next as Kind)}
						options={type !== "mcp" ? SIGN_INS.filter((option) => option.value !== "oauth") : SIGN_INS}
					/>
					{kind === "token" && (
						<Input
							type="password"
							autoComplete="new-password"
							aria-label="API token"
							placeholder="Token, sent as a Bearer token"
							value={token}
							onChange={(e) => edit(setToken)(e.target.value)}
						/>
					)}
					{kind === "header" && (
						<div className="kb-add-server__pair">
							<Input
								aria-label="Header name"
								placeholder="X-Api-Key"
								autoComplete="off"
								spellCheck={false}
								value={header}
								onChange={(e) => edit(setHeader)(e.target.value)}
							/>
							<Input
								type="password"
								autoComplete="new-password"
								aria-label="Header value"
								placeholder="Value"
								value={token}
								onChange={(e) => edit(setToken)(e.target.value)}
							/>
						</div>
					)}
					{kind === "oauth" && <ClientIdFields client={client} onChange={edit(setClient)} />}
					{(kind === "token" || kind === "header") && (
						<span className="kb-settings__hint">
							<KeyRound size={12} aria-hidden /> Sent only to this server. It is never shown again, and bots never see
							it.
						</span>
					)}
				</div>
				<TestResult result={result} />
			</div>
			{leaving && (
				<DiscardChanges onDiscard={onClose} onClose={() => setLeaving(false)}>
					The server you typed in has not been added.
				</DiscardChanges>
			)}
		</Dialog>
	);
}

function TestResult({ result }: { result: Result }) {
	if (result.state === "idle") return null;
	if (result.state === "testing")
		return (
			<p className="kb-server-status" role="status">
				<StatusBadge state="loading" size={14} /> Connecting…
			</p>
		);
	if (result.state === "ok")
		return (
			<p className="kb-server-status" data-state="ok" role="status">
				<CircleCheck size={14} aria-hidden />
				<span>
					Connected. {result.tools.length} {result.tools.length === 1 ? "tool" : "tools"}
					{result.tools.length > 0 ? `: ${toolSummary(result.tools)}` : ""}
				</span>
			</p>
		);
	return (
		<p className="kb-server-status" data-state={result.state === "signin" ? "signin" : "error"} role="alert">
			{result.state === "signin" ? <KeyRound size={14} aria-hidden /> : <CircleAlert size={14} aria-hidden />}
			<span>{result.text}</span>
		</p>
	);
}
