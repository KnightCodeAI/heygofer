# 0240. An app's sign-in counts only for the account that started it

- Status: accepted
- Code: `packages/core/src/connectors/app-sign-in.ts`, `packages/core/src/connectors/account.ts` (`finishAppSignIn`,
  `refuseAppSignIn`), `apps/api/src/app.ts` (`appSignedIn`)

## Context

Connecting an app through Composio gives a link to the app's sign-in page. Whoever opened the link and agreed connected
their own Gmail to the account that made the link, because HeyGofer only asked Composio whether the connection was
active. Sending someone such a link was enough to read their mail.

## Decision

- Composio sends the browser back to `/api/apps/callback/<state>`, with a random state of which only the hash is stored.
- A connection is `approved` when the browser that arrives there is signed in to the account that started it and
  Composio says the connection is active. The app list, the bots' tools and app events use approved connections only.
- The address works for one hour. Someone who arrives before the app said yes ends the sign-in: whoever started it could
  otherwise wait there for the person they sent the link to. Every approval is held for two seconds, so the browser that
  really agreed has time to arrive and be refused.
- If another account or nobody is signed in there, the connection is deleted at Composio, also when it was approved in
  the last ten minutes, and the account's security log says so. After those ten minutes the address does nothing, so an
  old link in a browser's history cannot remove a good connection.
- A delete that Composio does not answer is tried again by the `connector-revoke` job. When it runs, it also
  removes sign-ins that were never finished.
- Disconnecting an app takes the approval from all its connections at once, so one that Composio did not delete cannot
  come back.
- Connections made with a key need no approval: whoever typed the key has it.

## Consequences

Someone who finishes the sign-in in a browser without a HeyGofer session has to sign in there and connect again. A
connection that never comes back stays unused until a later sign-in or a disconnect revokes it (ADR 0136); after its
hour the app goes back to the connection it had before.

Someone who knows the address and arrives more than two seconds before the browser that gave the yes is still approved,
until that browser arrives and the connection is removed. HeyGofer gives the address to Composio only. Whether Composio
shows it to someone who cancels a sign-in was not checked.
