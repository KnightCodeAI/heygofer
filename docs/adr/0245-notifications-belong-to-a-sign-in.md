# 0245. A browser's notifications belong to the sign-in that turned them on, and a failed one is sent again

- Status: accepted
- Code: `packages/core/src/inbox/presence.ts` (`addSubscription`, `takeFromOtherAccounts`),
  `packages/core/src/auth/session.ts` (`revokeSession`, `signOutDevices`), `packages/adapters/src/bots/inbox.ts`
  (`pushTo`, `retryPush`), `packages/ui/src/client/device-push.ts`

## Context

A push subscription belonged to the account only. Someone who signed out, or signed a lost phone out from another
device, kept getting their bots' notifications there, with the first words of the reply when previews are on. When the
server had no row for a browser (the save failed, the push service moved it, the server's key changed), Settings still
said notifications were on, because it asks the browser. And a notification the push service did not take was dropped:
the owner never heard that a bot waits for an approval.

## Decision

- A subscription keeps the id of the session that added it. Ending a session deletes it. "Sign out other devices" keeps
  only the subscription of the session that asks.
- Turning notifications on in a browser takes that browser from any other account. The other account's row must hold the
  same secret, so knowing an address is not enough to silence someone.
- The app registers the browser again each time it opens, when it has a subscription, and makes a new one when the
  server's key changed. Signing out gives the subscription up in the browser too.
- Devices are sent to side by side, with 15 seconds each. An answer of 429 or 5xx, or none, puts that one device's
  notification off to a `push-retry` job: after half a minute, 2, 10 and 30 minutes, or later if the service asks, up to
  an hour. It is dropped when the owner is back in the app. Any other refusal is logged and not tried again.

## Consequences

A notification can arrive twice when the push service took it and its answer was lost. It has the bot's tag, so the
second replaces the first. A session that runs out by itself keeps its notifications, so someone who only reads them
does not lose them after 30 days. Subscriptions made before this have no session until the app is opened there again;
"Sign out other devices" removes them.
