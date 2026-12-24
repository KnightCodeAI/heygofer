# 0250. A routine's limits are kept before its run starts, and follow the run that carries it on

- Status: accepted
- Code: `packages/adapters/src/bots/lane.ts` (`keepLimits`, `placedRunInputs`, `failedRunLimits`),
  `packages/adapters/src/bots/backup-models.ts` (`fallBack`), `packages/adapters/src/runs/wake.ts` (`retryRun`),
  `packages/core/src/approvals/gate.ts` (`computerChecker`)

## Context

`run_inputs` says under which limits an input runs: a routine's grant, whether it only tells, or nothing for the
owner's own words. An action looks its run's rows up, and no row means no limits. Three ways led to no row for a
routine that only tells, so in "Never ask" it sent mail with no card:

- The model failed. Its inputs were settled and their rows deleted, and the run that carried on (a backup model, or the
  owner's Retry) had none.
- The row was written after the run had started, and that write failed.
- Commands and clicks on the owner's own computer never looked.

## Decision

1. The row is written by the input's request id before the input is submitted, and gets the submission's id after. A row
   without one is matched to its submission by the request id.
2. When a model failure settles an input, its limits are kept in `bot_meta` (`failed_run:<submission>`) until the
   failure is handled. The run that carries on, or an offered Retry, gets a row with the limits of all the failed run's
   inputs together, by the same rule as inputs that share a run.
3. What cannot be found counts as only tells: a failed input with no limits kept, and a Retry with no row.
   The card then says that the action always asks, because no routine that only tells is known to be in the work.
4. In work with a routine that only tells, a command, click, key or typing on the owner's own computer is refused, with
   words that have the bot tell the owner. There is no card: an approved click would land on a screen that has changed
   since, and an approved command would hold the answer to the card open while the desktop app asks again.

## Consequences

A Retry offered before this change, or more than seven days old, asks before each action, also for the owner's own
request. A row whose input never started is deleted after seven days. The bot's own cloud computer is not covered: a
routine that only tells still browses and runs commands there.
