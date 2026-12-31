# 0139. MCP server credentials stay sealed, and OAuth renewals never lose a rotated token

- Status: accepted
- Code: `packages/core/src/connectors/mcp-servers.ts` (`finishSignIn`, `signOutAll`, the shared renewals),
  `packages/core/src/connectors/mcp-secrets.ts`, `packages/core/src/connectors/mcp-renewals.ts`
  (`RotationSafeProvider`), `packages/core/src/connectors/mcp-revoke.ts` (`endSignIn`)

## Context

Servers sign in with none, a bearer token, a named header or OAuth. Many processes may serve an account, and servers
that rotate refresh tokens refuse every use of a token but the first.

## Decision

Secrets and tokens are sealed in the account's credential store and never leave the object; every request goes through
the guarded fetch, with Node pinning each connection to a checked address. Renewals are shared per account, server,
address and client in a process, so concurrent calls wait for one refresh. When a renewal is refused but the stored
refresh token changed since this provider read it, another caller's renewal succeeded and the sign-in is kept. The
OAuth `state` is single use, read and removed under the document's row lock, so two tabs cannot both spend it.

Disconnecting takes the stored sign-in and deletes it in one step, also when it cannot be opened any more. A failed
write is an error and changes nothing. The tokens are then revoked at the address the authorization server published
(RFC 7009): the refresh token, then the access token, with the client signed in as at the token endpoint. That runs
beside the rest of the disconnect, so a later step that fails does not leave the tokens alive. A server that publishes
no address, does not answer in 8 seconds, or answers with anything but success may still list HeyGofer as allowed, so
the reply carries `stillAllowed` and the screen says where to end it. An OAuth error counts whatever the status, except
that the token is not valid any more. It is not retried: that would keep tokens the owner asked to be rid of. It is
also logged, with the service's host: when a later step of Disconnect fails, the reply does not carry it, and a second
Disconnect finds no sign-in to end. Setting another client id for a server ends its sign-in too, and that is only in the
log.

Deleting the account ends every stored sign-in the same way, all services at once. The tokens are sent before anything
else is written, so a later step that fails neither stops that nor hides its answer. A service that may still list
HeyGofer as allowed is only logged, with its host: the page signs out as soon as the deletion is accepted, the deletion
may go on longer than its request, and a retry would need the tokens. The help page says where to end what is left. Only
a failed read or write stops the deletion, and its next pass takes the sign-ins that are left.

A sign-in that finishes while the account is being deleted looks at the account again once its tokens are stored. When
the account is closed, it ends that sign-in itself, because the deletion may have passed that step already. It ends the
tokens stored before the sign-in too: a service may hand out the same token again, and removing the stored sign-in here
hides it from the deletion. Two sign-ins are the same only when the access token and the refresh token both match,
because a service may keep one and change the other. New tokens that cannot be stored are revoked at once, also when the
database fails before they are written. Only tokens the code exchange itself brought count as new; a renewal may have
stored others meanwhile, and those stay in use. New tokens that share one with the stored sign-in are left alone:
revoking the shared one would end the sign-in that still works. The same goes for a renewal that comes too late. They
are compared with the sign-in stored at that moment, of the same client. The other new token may stay valid at the
service, so that is logged. When the account is closed, there is nothing to protect, and every known token is ended.

A sign-in that is being finished belongs to the `state` stored when it began. Disconnect removes it, so tokens that come
back later find no `state`: they are revoked and not stored, and the owner reads that the app was disconnected. Two
sign-ins that are started side by side share one `state`. The first to finish leaves it as `finished`, so the second is
not taken for one that was disconnected: its tokens replace the first one's. The same goes for tokens that pressing
Connect renews: they are stored only while the sign-in they belong to is. That is the sign-in whose refresh token was
used, which another tab may have finished since Connect was pressed. When Disconnect comes after the tokens are stored,
while the server's tools are read, the app has no connection any more, and the sign-in is ended then. When the owner has
already pressed Connect again, there is a connection but no finished sign-in (`signIn`), and the app is not called
connected either. What such a late check read is not stored. Only the write of new tokens replaces tokens and gives the
sign-in its new id. Whatever else such a sign-in writes on its way keeps the stored tokens, so one that fails leaves the
old sign-in and its renewals working. The same goes for a renewal: until it has new tokens it keeps the ones that are
stored, and when its sign-in is gone it stops, before it registers a new client at the service. A renewal that the
service refuses drops only the tokens it used: another process may have stored new ones since it looked. And it leaves
the stored `state` and its verifier alone, because the owner may be at the service in the middle of a new sign-in.

Each finished sign-in has an id of its own, stored with its tokens. One that finished before there were ids has none, so
a sign-in that begins where none is stored gets a mark of its own (`started`): it is never taken for the old one that
was disconnected before it. A renewal saves only while its sign-in is the stored one, also when another process's
refused renewal has just removed the tokens. When the owner disconnected or signed in again meanwhile, it stores nothing
and revokes the tokens it was just given, with the client of its own sign-in. Replacing a client ID revokes the old
sign-in the same way, and does not report the answer. It waits for it only when the same client ID is entered again,
because a service may end every sign-in of a client at once.

## Consequences

Parallel calls do not sign the owner out. Refreshing per call, or treating every refused renewal as a lost sign-in,
would disconnect servers that rotate tokens. Deleting the tokens without revoking them would leave access alive at the
service after the owner was told the app is disconnected.
