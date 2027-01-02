# 0245. A browser's notifications belong to the sign-in that turned them on, and a failed one is sent again

- Status: accepted
- Code: `packages/core/src/inbox/presence.ts` (`addSubscription`, `takeFromOtherAccounts`, `owe`, `owedTo`),
  `packages/core/src/auth/session.ts` (`revokeSession`, `signOutDevices`), `packages/adapters/src/bots/inbox.ts`
  (`flushPushes`, `retryPush`), `packages/ui/src/client/device-push.ts`

## Context

A push subscription belonged to the account only. Someone who signed out, or signed a lost phone out from another
device, kept getting their bots' notifications there, with the first words of the reply when previews are on. When the
server had no row for a browser (the save failed, the push service moved it, the server's key changed), Settings still
said notifications were on, because it asks the browser. And a notification the push service did not take was dropped:
the owner never heard that a bot waits for an approval.

## Decision

- A subscription keeps the id of the session that added it, and is only added while that session is live. Signing out
  deletes it, here or from another device, and so does closing the account. The subscriptions from before this said
  nothing of their session, so the migration removed them, and their owners turn notifications on again.
- Turning notifications on in a browser takes that browser from any other account. The other account's row must hold the
  same secret, so knowing an address is not enough to silence someone.
- The browser remembers which account turned notifications on. When the app opens for that account it registers the
  browser again, with a new subscription when the server's key changed. When it opens for another account the browser
  gives the subscription up: that person did not ask for notifications here. Signing out in the app gives up whatever
  subscription the browser holds, if the browser does so within 2 seconds.
- What a browser still has to be told is kept in `owed_pushes`: for each bot the newest notification of each kind and
  topic, with its time and without the words. A notification the browser's push service took clears the rows it told,
  and no others. After 429, 5xx or no answer they stay, and the browser's one `push-retry` job tries again after half a
  minute, 2, 10 and 30 minutes, or later if the service asks, up to an hour. After the last try the rows go, except
  those of the last half hour: they came while that try was on its way, and their own first try has started new ones. A
  browser the service no longer knows (404, 410) is removed; any other answer is logged and the rows go.
- Each try after the first is built from the rows and today's settings. A row is dropped once the owner was in the app
  after it, or, with a line in the log, after five hours. It is left out, and stays, while its bot is archived, its kind
  is turned off, or it says that a bot needs the owner and the bot no longer does. Several rows make one notification,
  and a new notification takes the waiting rows with it, so a later one does not follow with older news.
- Every send, retry and settle takes one lock for the account first (`lockPushes`), so an older row never replaces a
  newer one, and then locks the browsers it is about, in the order of their addresses. Whatever removes browsers takes
  no such lock: it locks them in the same order before the rows they are owed go with them, so neither ends the other.
- The push service keeps a notification for a phone that is off for a day when it says that a bot needs the owner, and
  for four hours otherwise. On the phone the two have different tags, so later news does not replace it.

## Consequences

A notification that is sent again never shows its first words, also when previews are on. It can arrive twice when the
push service took it and its answer was lost, and two sent at the same moment can arrive in either order. A notification
held while the owner was in the app goes out with the words it was held with. A phone that was off can show that a bot
needs the owner after that was answered on another device, up to a day later. That costs a tap; an approval nobody hears
of costs the work.

A session that runs out by itself keeps its notifications, so someone who only reads them does not lose them after 30
days. That browser is no longer in the list of devices, so only "Sign out other devices" reaches it.
