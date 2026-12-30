# 0252. A retry belongs to the run that failed, not to its routine

- Status: accepted
- Code: `packages/adapters/src/bots/routines.ts` (`fireDue`, `routineOutcome`, `giveUpFailing`, `withdrawIfOff`),
  `packages/adapters/src/bots/lane.ts` (`withdrawRun`), `packages/adapters/src/bots/alongside.ts` (`settle`),
  `packages/core/src/routines/store.ts` (`endRetry`, `lastRunsFailed`), `packages/core/src/routines/fire.ts`
  (`mayRetry`, `routineInput`), `packages/db/prisma/migrations/0074_retry_per_failed_run`

## Context

A failed run is tried again after 1 minute and then after 5, and a third failure pauses the routine. `routine_retries`
held one row per routine. So when one message's run failed and the next message's run ended well in the minute between,
the row was deleted: the owner had read "Trying again in 1 minute", and nothing ran. When the second run failed too, its
row took the place of the first. A retry was also dropped when the routine had just run 30 times in a minute, and when
the routine was a one-time reminder, which turns itself off as it fires.

## Decision

- `routine_retries` has one row per failed run, by the request id of the run that failed last. When its retry fires, the
  row moves to the retry's request id. The end of a run counts or deletes only its own row.
- A routine is paused, and all its rows deleted, when one run and its retries failed three times, or when the routine's
  last three ended runs all failed, whatever run they retry. Counted per run only, a webhook routine with ten events a
  minute and a revoked model key would fail about 60 times, with a note for each, before the first run had its third
  try. Only runs since the routine was last changed count, so a routine that is turned on again has all its tries. A run
  that says itself that it failed (`my_routines`, action `failed`) counts as one that ended well here, because the model
  answered.
- A retry is named after the run that failed first, with how many failures came before it and its own time. Named by the
  schedule's next time, two failed runs retried in one pass had one name, and that fails the whole alarm (0242).
- A retry that meets the limit of 30 runs a minute waits another minute, ten times at most. Then it is dropped and the
  chat says so. Without an end to it, a routine that stays above the limit would collect rows for ever.
- A routine that is off because its time is over (a one-time reminder whose time has passed, a last run before the end
  date) is still tried again, also after the end date. After three failures it is not paused, since turning it on again
  would never run it: the owner reads, and gets a notification, that it will not run again.
- One that the owner, its failures or the bot itself (`finish`) turned off is not tried again. The owner then reads that
  the run failed and nothing more. `finish` deletes the waiting retries too.
- Whether a run failed is read from the run's own record, not from the conversation's last failure, which the next
  message clears. When a backup model carries a run on, the record is the one of that model's work
  (`carriedOn` in `routine_input`). Example: the backup model failed too, and the run was recorded as ended well.

- A run that still waits when its routine is turned off does not start, and counts as stopped. Example: 30 messages come
  in a minute with a revoked key. The third failure pauses the routine, and the other 27 runs would each have called the
  model and posted that they failed. The owner's Test starts all the same, and so does a run that the engine already
  has.
- Runs beside the chat count too: the third failed one in a row pauses the routine and asks the owner. Before, a routine
  whose runs all went there, because its bot was busy for hours, failed for ever and nobody was told.

## Consequences

A row from before the change has an empty request id. While it waits it is fired like any other, with a name made from
its time (`legacy-<due_at>`), so that it cannot have the name of the schedule's next run. When its retry was already
under way, it is taken by the first retry of that routine to end with the same number of failures. That is nearly always
its own; when it is not, one run is tried once more than it should be. A failed run beside the chat is not tried again,
as before, and a retry that runs there and fails is the last one.
