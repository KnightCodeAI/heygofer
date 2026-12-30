# 0058. Account deletion: tombstone, stop billing, stop the bots, revoke, destroy, then delete rows

- Status: accepted
- Code: `packages/adapters/src/account/delete-account.ts` (`deleteAccount`, `finishDeletion`, `sweepDeletions`),
  `packages/core/src/connectors/mcp-servers.ts` (`signOutAll`),
  `packages/adapters/src/bots/billing.ts` (`revokeBilling`, `applyStripeEvent`),
  `packages/adapters/src/bots/computers.ts` (`ensureRunning`, `computerAlarm`, `withComputer`),
  `packages/adapters/src/providers/answer-within.ts`, `packages/core/src/routines/app-events.ts` (`connectionOwner`),
  `apps/api/src/app.ts` (`servePanel`), `packages/core/src/account/deletion.ts` (`staysOpen`, `closeAccount`,
  `revokeIntegrations`, `deleteAccountRows`)

## Context

Deleting an account touches running bots on any process, outside providers (integrations, bank links, Stripe),
computers, object storage and rows. Jobs and webhooks can arrive during or after the deletion.

## Decision

1. `closeAccount` writes a tombstone, signs every device out, and takes back what can be opened without signing in
   (shared pages and teams, calendar feeds, link codes), in its own commit. Every job checks `isDeleted` before
   recreating anything, or finds nothing to do because its rows went at the closing (held notifications), and no start
   of a computer begins from here on; one that was under way ends, and a pass after it destroys that computer too. No
   session of a closed account is accepted, and an app's panel is no longer served. What a session had open (chat
   connections, bot screens, a call, the desktop app's link) is closed by the next check, which the API makes every 30
   seconds (`apps/api/src/sockets/serve.ts`). An event from a connected app is dropped. A late Stripe event for the
   account changes nothing here: a customer it names, from a checkout paid after the closing, is removed, and a top-up
   or a plan period paid after the closing is refunded. A payment made before it is not, like any credit that is left,
   with one exception: a top-up that was never credited. Example: it was paid at 10:00, the hook failed, the account
   closed at 10:05, its rows were gone at 10:07, and Stripe sends the event again at 10:30. The credit rows tell while
   they are there. When they go, the tombstone keeps the names of the top-ups that were credited (`credited_top_ups`),
   which are Stripe's payment ids and nothing else. An account whose rows went before that column existed cannot tell:
   nothing is refunded and the log names the payment. A period paid for late, after the closing, is refunded too,
   although it was used. A credit and the closing never overlap: a Stripe event takes a shared lock on the account's row
   and looks for the tombstone before it credits (`staysOpen`), and `closeAccount` takes a lock that waits for it. So an
   event that Stripe delivers twice while the account closes is credited or refunded, not both. `deleteAccountRows`
   locks the row too before it reads the credits, so one still being written is in the list. Stripe gives the time of a
   payment in whole seconds: a payment in the second of the closing counts as late and is refunded, also when it was
   credited just before. When Stripe names no payment of a paid invoice, the hook fails for a day, so that Stripe sends
   the event again. After that the payment is logged and left, since an invoice that was settled outside Stripe may
   never get one. A part of an invoice that was paid outside Stripe, next to a part that is refunded, is logged too. The
   account is looked up again after an event is stored: when it closed in between, the deletion may have read the
   customers before this one was there.
2. The Stripe customers are removed first, since the person can no longer sign in to cancel: all of them, because every
   plan checkout makes a new customer, and a plan paid in two tabs gives two (`stripeCustomers`). Then every bot is
   stopped, all at once: a running bot closes only after its idle time, so one at a time would pass the 60 s deadline. A
   bot that no process holds is not woken just to be told to stop. Then the sign-ins to MCP servers are ended at their
   services (`signOutAll`, ADR 0139), the integration connections revoked and the computers destroyed, while the
   credentials to do so still exist. Each of these, and each customer, sign-in, connection and computer, is tried on
   every pass, also when one before it failed: a connection that cannot be revoked must not keep a plan billing. The
   exception is a connection with a registered event that could not be removed, and every connection when the events
   could not be listed. They wait for the next pass, because the provider lists only active events and may stop naming
   one whose connection is gone. They wait for a day after the closing and are then revoked anyway: a connection can
   read the person's data and an event without one cannot. From then on the deletion goes on without the events, and the
   log says whether Composio refused to remove some or could not list them. Waiting would keep the person's chats and
   files for good. The rows that name them all stay until the end, so a pass after one that failed finds everything
   again. A computer is destroyed under its lease, so a save or an update under way ends first. The pass waits up to two
   minutes for a lease that another process holds, and in its own process for as long as the work before it takes. When
   the wait is not enough, the next pass destroys what the update left. Each request to Stripe and Composio is given up
   after 30 seconds, and each removal of a computer after 60: a service that takes connections and never answers would
   hold one of the worker's four slots for most of an hour.
3. Only when all of them worked are the stored objects deleted, then every account row. No bot of the account runs
   anywhere by then, so no run writes after its rows are gone.

Running the deletion again after a failure finishes it. The `account-delete` job does that until it is done, waiting
longer after each failure, up to six hours, and never gives up; the queue keeps the reason of its last failure. It is
queued before the tombstone: queued after, a crash between the two would leave a closed account that waits for the
sweep. A job that finds no tombstone does nothing. `deletion-sweep` runs every hour, looks for accounts closed over an
hour ago that still have rows, logs how many there are, and queues a job for each that has none: a job can be lost, and
accounts left half deleted before the job existed never had one. It leaves a waiting job alone. Queuing over it would
start its waits again, so a deletion that cannot finish would be tried about eight times an hour for ever.

Confirming the deletion answers that it is done also when the job has to finish it, since the person can do nothing
more. It answers after 30 seconds at the latest: a service that takes connections and never replies would otherwise hold
the request until a proxy cuts it and the person reads an error. The pass goes on after that answer and can run beside
the job's. That is safe, since every step finds what the other already did and counts it as done. Until it is done, a
sign-in to the account is refused and says why (`AccountClosing`). Before, the person stayed signed in to an account
whose bots never start, and only pressing Delete again finished it.

Rejected: deleting rows first and cleaning outside resources from a log (credentials needed for revocation would be
gone) and one transaction for everything (outside calls cannot roll back).

## Consequences

Deletion is safe to retry. It removes every Stripe customer it knows of. Two can be left: one of a second plan bought
before `earlierCustomers` was kept, which nobody here knows, and one whose removal fails for longer than the three days
Stripe sends an event again. The first is removed at its next event, and what it paid after the closing is refunded. If
rows were deleted first, the credentials needed to revoke connections would be gone. If the tombstone came later, a job
could recreate the account during deletion.
