# 0194. Single-holder work runs under a fenced lease checked inside every commit

- Status: accepted
- Code: `packages/db/src/leases.ts` (`withLease`, `assertLeaseHeld`, `keepRenewed`), `packages/db/src/harness-storage.ts` (`openHarnessStorage`),
  `packages/adapters/src/runs/runner.ts` (`onReport`)

## Context

A bot's run or a computer's start must be done by one process at a time, and a process can pause, lose its network or
die mid-work.

## Decision

The work holds a lease row with an expiry and a fence from one sequence, so a later holder always outranks earlier
ones. The lease is renewed every fifth of its TTL, counted from when the take was sent, and the holder treats it as lost
a renewal interval before the database would, so it stops before another may start. Each storage commit checks the
lease in the same transaction and locks the row until commit, so a process that lost its lease cannot commit late.
Registering and opening the bot's storage need only the account, not the lease. A release that fails leaves the lease
to lapse, which is safe.

One failed read or commit ends the engine's session for good, and the session cannot be used again in that process. The
bot then closes and gives its lease back, so the run goes on when the bot is opened again: by the next message, or by
the worker's recovery, which looks for bots with open work and no lease. Closing waits for the tools that still run, and
the lease is held until then, so no other process starts the bot while an email is on its way. An outward action that
had begun is never run again: the next session reports it as interrupted.

## Consequences

Two processes never both write a bot's state. A bot that stays open with a dead session holds its lease forever, and
recovery passes it by. Checking the lease outside the commit's transaction reopens the late-write
race.
