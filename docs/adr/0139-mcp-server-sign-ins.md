# 0139. MCP server credentials stay sealed, and OAuth renewals never lose a rotated token

- Status: accepted
- Code: `packages/core/src/connectors/mcp-servers.ts` (`RotationSafeProvider`, `finishSignIn`, the shared renewals),
  `packages/core/src/connectors/mcp-revoke.ts` (`endSignIn`)

## Context

Servers sign in with none, a bearer token, a named header or OAuth. Many processes may serve an account, and servers
that rotate refresh tokens refuse every use of a token but the first.

## Decision

Secrets and tokens are sealed in the account's credential store and never leave the object; every request goes through
the guarded fetch, with Node pinning each connection to a checked address. Renewals are shared per account, server,
address and client in a process, so concurrent calls wait for one refresh. When a renewal is refused but the stored
refresh token changed since this provider read it, another caller's renewal succeeded and the sign-in is kept. The
OAuth `state` is single use, read and removed under the document's row lock, so two tabs cannot both spend it.

Disconnecting deletes the stored tokens first, then revokes them at the address the authorization server published
(RFC 7009): the refresh token, then the access token. A server that publishes none, does not answer in 8 seconds, or
answers with anything but success may still list HeyGofer as allowed, so the reply carries `stillAllowed` and the
screen says where to end it. It is not retried: that would keep tokens the owner asked to be rid of.

## Consequences

Parallel calls do not sign the owner out. Refreshing per call, or treating every refused renewal as a lost sign-in,
would disconnect servers that rotate tokens. Deleting the tokens without revoking them would leave access alive at the
service after the owner was told the app is disconnected.
