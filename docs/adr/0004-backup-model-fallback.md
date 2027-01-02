# 0004. A conversation returns to its bot's model at run start, stays on a backup while the model rests, and a refusal offers no retry

- Status: accepted
- Code: `packages/adapters/src/bots/backup-models.ts` (`returnToOwnModel`, `fallBack`, `lastRun`, `REFUSED`)

## Context

When a bot's model fails, the run carries on with the account's next backup model. Afterwards the conversation must
go back to the bot's own model, but not too early and not too late. Example: a run ends well on a backup; its replies
are delivered and only then does the return happen. A message the owner sent in between starts its run still on the
backup.

## Decision

- The return also happens when a run is about to start on an idle bot (`returnToOwnModel`), unless the last run's
  failure is still to be handled by `fallBack`. Returning only at run end was rejected because of the gap above.
- While the bot's own model rests after a failure (`MODEL_REST`), the conversation stays on the backup that answered,
  instead of retrying the failing model at every run. When every model failed it goes back anyway, for Try again.
- Whoever waits for the failed run, a chat or another bot, waits for the backup's run instead (`waitOnRunInstead`).
  When no model is left, a bot that asked is told so, as a chat is.
- A Stop, a pause or a clear can come after the model failed and before the backup starts. There is nothing left to
  abort then, so the failure is marked as stopped (`keepStopped`) and no backup carries on. The chat still says that the
  model failed. A routine's run stopped at that moment counts as stopped, not as failed, so it is not tried again.
- When nothing is left, a failure matching `REFUSED` (a content filter or a region the provider does not serve, as
  `guardModelReply` names them) gets no Try again: the same request would be refused again.

## Consequences

Owners see consistent model use and no retry button that cannot work. Removing the start-of-run return, the resting
check, or the `REFUSED` test changes behaviour no type catches.
