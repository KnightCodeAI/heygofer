# 0196. Every query runs in a row-level-security scope core never chooses

- Status: accepted
- Code: `packages/db/src/scope.ts` (`inAccount`, `asSystem`), `packages/db/src/database.ts` (`scopedDatabase`), `packages/db/src/harness-storage.ts` (`accountDatabase`), `packages/db/src/client.ts` (`loginIsBound`), `packages/db/src/migrate.ts` (`provisionRuntimeLogin`), `packages/ports/src/sql.ts`

## Context

All accounts share one database. A query that forgets its account filter must not leak another account's rows.

## Decision

Every request and job runs its queries in a transaction that names the account it acts for (`app_account_id()`), or in
the audited system scope (`app_system()`) with a logged label for work before an account is known (sign-in, webhook
routing, recovery). A transaction that sets neither sees no rows. Core receives an already-scoped `Sql` and never opens
connections or picks its scope. A lone query runs in its own short transaction, since the setting lasts only as long as
one. Services log in as a runtime login that is a member of `bots_app` only: no superuser, no BYPASSRLS, not the
tables' owner (an owner is exempt from its tables' policies); migrations run as the owner. A service warns when its
login is not bound.

One lookup uses the system scope although the account is known: the check of an open bot screen
(`packages/adapters/src/bots/computer-screens.ts`). It asks whether the screen is revoked, which belongs to the account,
and whether the session is still live, which is read in the system scope. One transaction answers both, since the check
runs for every file and connection of the viewer. The account comes from the signed token, and the query names it
(`account_id = $3`).

## Consequences

Forgetting a `WHERE account_id` cannot leak data. Running services as the owner, or one login for both, silently
disables every policy.
