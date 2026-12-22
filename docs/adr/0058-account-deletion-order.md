# 0058. Account deletion: tombstone, stop billing, stop the bots, revoke, destroy, then delete rows

- Status: accepted
- Code: `packages/adapters/src/account/delete-account.ts` (`deleteAccount`, `finishDeletion`, `sweepDeletions`),
  `apps/api/src/app.ts` (`/hooks/stripe`), `packages/core/src/account/deletion.ts` (`closeAccount`,
  `revokeIntegrations`, `deleteAccountRows`)

## Context

Deleting an account touches running bots on any process, outside providers (integrations, bank links, Stripe),
computers, object storage and rows. Jobs and webhooks can arrive during or after the deletion.

## Decision

1. `closeAccount` writes a tombstone, signs every device out, and takes back what can be opened without signing in
   (shared pages and teams, calendar feeds, link codes), in its own commit. Every job checks `isDeleted` before
   recreating anything, so the account stays frozen from here on, and no session of a closed account is accepted. What a
   session had open (chat connections, bot screens, a call, the desktop app's link) is closed by the next check, which
   the API makes every 30 seconds (`apps/api/src/sockets/serve.ts`). A late Stripe event for it is ignored.
2. The Stripe customers are removed first, since the person can no longer sign in to cancel. Then every bot is stopped,
   all at once: a running bot closes only after its idle time, so one at a time would pass the 60 s deadline. A bot that
   no process holds is not woken just to be told to stop. Then the integration connections are revoked (their
   registered events first) and the computers destroyed, while the credentials to do so still exist. Each of these is
   tried on every pass, also when one before it failed: a connection that cannot be revoked must not keep a plan
   billing.
3. Only when all of them worked are the stored objects deleted, then every account row. No bot of the account runs
   anywhere by then, so no run writes after its rows are gone.

Running the deletion again after a failure finishes it. The `account-delete` job does that until it is done, waiting
longer after each failure. It is queued before the tombstone: queued after, a crash between the two would leave a closed
account that nothing finishes. A job that finds no tombstone does nothing. `deletion-sweep` queues it again every hour
for each account with a tombstone and rows, and logs how many there are: a job can be lost or give up, and accounts left
half deleted before the job existed have none.

Confirming the deletion answers that it is done also when the job has to finish it, since the person can do nothing
more. Until it is done, a sign-in to the account is refused and says why (`AccountClosing`). Before, the person stayed
signed in to an account whose bots never start, and only pressing Delete again finished it.

Rejected: deleting rows first and cleaning outside resources from a log (credentials needed for revocation would be
gone) and one transaction for everything (outside calls cannot roll back).

## Consequences

Deletion is safe to retry and leaves nothing billable behind. If rows were deleted first, the credentials needed to
revoke connections would be gone. If the tombstone came later, a job could recreate the account during deletion.
