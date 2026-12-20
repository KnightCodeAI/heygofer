# 0058. Account deletion: tombstone, stop the bots, revoke, destroy, then delete rows

- Status: accepted
- Code: `packages/adapters/src/account/delete-account.ts` (`deleteAccount`, `finishDeletion`), `apps/api/src/app.ts`
  (`/hooks/stripe`), `packages/core/src/account/deletion.ts` (`closeAccount`, `revokeIntegrations`, `deleteAccountRows`)

## Context

Deleting an account touches running bots on any process, outside providers (integrations, bank links, Stripe),
computers, object storage and rows. Jobs and webhooks can arrive during or after the deletion.

## Decision

1. Write a tombstone first, so recovery jobs cannot recreate the account. A late Stripe event for a deleted account
   is ignored.
2. Stop every bot (only after the tombstone). All bots are stopped in parallel: a running bot closes only after its
   idle time, so stopping them one at a time would exceed the 60 s deadline. A bot that no process holds is not woken
   just to be told to stop.
3. Revoke connections and destroy computers while their credentials still exist.
4. Delete stored objects, then rows.

A failure stops before anything is lost, and running the deletion again finishes it.

The order is fixed:

1. `closeAccount` writes a tombstone and signs every device out, in its own commit. Every job checks `isDeleted` before
   recreating anything, so the account stays frozen from here on.
2. The account's bots are stopped; rows are deleted only once no bot of the account runs anywhere (the caller holds
   each bot's lease or found it free), so no run writes after its rows are gone.
3. Integration connections (their registered events first), bank links and Stripe customers are revoked, and computers
   destroyed, while the credentials to do so still exist. A failure stops here, before anything is lost.
4. Stored file bodies, then every account row.

Running the deletion again after a failure finishes it. The `account-delete` job does that, every ten minutes until it
is done. It is queued before the tombstone: queued after, a crash between the two would leave a closed account that
nothing finishes. A job that finds no tombstone does nothing. Confirming the deletion answers that it is done also when
the job has to finish it, since the person can do nothing more. Until it is done, a sign-in to the account is refused
and says why (`AccountClosing`). Before, the person stayed signed in to an account whose bots never start, and only
pressing Delete again finished it.

Rejected: deleting rows first and cleaning outside resources from a log (credentials needed for revocation would be
gone) and one transaction for everything (outside calls cannot roll back).

## Consequences

Deletion is safe to retry and leaves nothing billable behind. If rows were deleted first, the credentials needed to
revoke connections would be gone. If the tombstone came later, a job could recreate the account during deletion.
