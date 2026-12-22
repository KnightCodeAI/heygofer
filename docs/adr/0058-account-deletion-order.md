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
   recreating anything, and a computer of a closed account never starts, so the account stays frozen from here on. No
   session of a closed account is accepted, and an app's panel is no longer served. A signed link to a computer's screen
   opens until the computer is gone, five minutes at most. A late Stripe event for the account is ignored.
2. The Stripe customers are removed first, since the person can no longer sign in to cancel. Then every bot is stopped,
   all at once: a running bot closes only after its idle time, so one at a time would pass the 60 s deadline. A bot that
   no process holds is not woken just to be told to stop. Then the integration connections are revoked (their
   registered events first) and the computers destroyed, while the credentials to do so still exist. Each of these, and
   each connection and computer, is tried on every pass, also when one before it failed: a connection that cannot be
   revoked must not keep a plan billing. The rows that name them stay until the end, so a pass after one that failed
   finds everything again. A computer is destroyed under its lease, so a save or an update under way ends
   first and cannot bring it back.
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
more. Until it is done, a sign-in to the account is refused and says why (`AccountClosing`). Before, the person stayed
signed in to an account whose bots never start, and only pressing Delete again finished it.

Rejected: deleting rows first and cleaning outside resources from a log (credentials needed for revocation would be
gone) and one transaction for everything (outside calls cannot roll back).

## Consequences

Deletion is safe to retry and leaves nothing billable behind. If rows were deleted first, the credentials needed to
revoke connections would be gone. If the tombstone came later, a job could recreate the account during deletion.
