# 0014. Maintenance jobs are stored, rerunnable, and never leave paid compute running

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`startMaintenance`, `runJob`, `armComputer`, `ensureRunning`)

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
- A failed start stops the partial machine before returning its unused reservation. One whose files were not put back is
  removed instead (ADR 0256).

## Consequences

Jobs survive a lost process and cost nothing when they fail. Reordering any of these (marking saved later, leaving
maintenance before restore, skipping the stop after a rebuild) either overwrites saved work or leaves a paid machine
running with nobody holding it.
