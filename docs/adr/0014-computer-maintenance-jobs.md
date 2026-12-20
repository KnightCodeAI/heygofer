# 0014. Maintenance jobs are stored, rerunnable, and never leave paid compute running

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`startMaintenance`, `runJob`, `armComputer`, `ensureRunning`),
  `packages/core/src/computers/failed-job.ts` (`staysToSave`)

## Context

Stop, Update, Recover and Reset rebuild or stop a computer. A process can die mid-job; a start can fail half way after
compute was reserved; viewers and runs try to wake the computer while a job works.

## Decision

- The job is stored in `maintenance_job` and run by the computer's alarm, which arms it as due now: no heartbeat or
  open screen may postpone it.
- The job records `saved` once its save is done, so a rerun does not save again. When an Update finds nothing asleep
  to resume, it is marked saved at once, so a rerun never saves the half-built new machine over the old workspace.
- The state stays `maintenance` while the workspace is restored, so no viewer or run wakes a half-restored machine.
- A computer that slept when the job began is stopped again after the rebuild; a Stop revokes the screens, since an
  open screen would wake the computer next time its page is shown.
- Before a job destroys the machine, and before a start makes an empty one, the computer is marked `unfilled`. The
  mark goes once the workspace is back. A marked machine is never called running and never woken, not even by an Update,
  so nothing saves it, and the next start destroys it and fills a new one from the last save. Before, a restore that
  failed left an empty machine marked running, and its next idle save put that emptiness over the owner's files.
- A job that fails is stored in `job_failed`, with whether the machine was emptied, and shown until the computer next
  starts or sleeps. It is not run again by itself: the owner decides.
- A Stop that fails leaves the computer running, with its holds and its reserved time, since the machine is still up. It
  then sleeps when idle, like any other. Where the provider keeps the files of a stopped machine, a save that fails
  does not stop the Stop.
- A job reads whether the computer runs when the job begins, not when it was asked for: a start may have finished
  between.
- A computer whose provider keeps nothing when it stops is not put to sleep while its save fails: it stays awake and
  tries again each idle time, for an hour from the first failure with nobody using it. Then it sleeps, and the pane says
  what was lost until the next good save. With no money left it sleeps at once.
- A failed start stops the partial machine before returning its unused reservation.

## Consequences

Jobs survive a lost process. A failed one costs nothing, except a Stop that leaves the computer running. Reordering any
of these (marking saved later, leaving maintenance before restore, dropping the `unfilled` mark, skipping the stop after
a rebuild) either overwrites saved work or leaves a paid machine running with nobody holding it.
