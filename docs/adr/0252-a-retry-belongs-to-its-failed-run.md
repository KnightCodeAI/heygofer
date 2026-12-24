# 0252. A retry belongs to the run that failed, not to its routine

- Status: accepted
- Code: `packages/adapters/src/bots/routines.ts` (`fireDue`, `routineOutcome`), `packages/core/src/routines/store.ts`
  (`endRetry`), `packages/core/src/routines/fire.ts` (`mayRetry`, `routineInput`),
  `packages/db/prisma/migrations/0074_retry_per_failed_run`

## Context

A failed run is tried again after 1 minute and then after 5, and a third failure pauses the routine. `routine_retries`
held one row per routine. So when one message's run failed and the next message's run ended well in the minute between,
the row was deleted: the owner had read "Trying again in 1 minute", and nothing ran. When the second run failed too, its
row took the place of the first. A retry was also dropped when the routine had just run 30 times in a minute, and when
the routine was a one-time reminder, which turns itself off as it fires.

## Decision

- `routine_retries` has one row per failed run, by the request id of the run that failed last. When its retry fires, the
  row moves to the retry's request id. The end of a run counts or deletes only its own row.
- Failures are counted per failed run and its retries. A third one in a row pauses the routine and deletes all its rows.
- A retry is named after the run that failed first, with how many failures came before it and its own time. Named by the
  schedule's next time, two failed runs retried in one pass had one name, and that fails the whole alarm (0242).
- A retry that meets the limit of 30 runs a minute waits another minute.
- A routine that is off because it is done (a one-time reminder, a last run before the end date) is still tried again.
  One that the owner or its failures turned off is not, and then the owner reads that the run failed and nothing more.

## Consequences

A row from before the change has an empty request id. While it waits it is fired like any other; when its retry was
already under way, the next run of the routine to end takes it. A failed run beside the chat is not tried again, as
before, and a retry that runs there and fails is the last one.
