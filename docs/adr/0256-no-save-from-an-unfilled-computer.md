# 0256. A computer whose files were not put back is never saved, woken or called running

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`provisionUnfilled`, `isUnfilled`, `fill`, `start`, `runJob`,
  `saveComputer`), `packages/core/src/computers/maintenance.ts` (`steps.provision`)

## Context

A new machine starts empty and is then filled from the last save. The filling can fail: storage does not answer, the
import breaks off, or the process dies. What was left then looked like the owner's computer. Two ways to lose files:

- The owner pressed Reset while storage was down. The old machine was gone, the new one was empty, and it was marked
  running. Ten idle minutes later its save became the newest one. Every later start takes the newest save, so the
  owner's files were in an older one that nothing restores.
- On a provider that keeps memory (E2B), a start failed the same way, and the empty machine was paused. The next use
  resumed it, still empty, and the next Update saved it.

## Decision

- The computer is marked `unfilled` just before an empty machine is made. The mark is taken off once the files are
  back. It is in the database, so it outlives a process that dies between the two.
- A marked computer is never saved: `saveComputer`, which every save goes through, refuses it.
- A marked computer is never resumed. The next start destroys the machine and fills a new one from the last save. An
  Update of a sleeping one does not wake it to save it.
- A job that ends with the mark still on stops the machine and stores the computer as stopped, not running.

The mark is set after the old machine was destroyed, not before: when destroying fails, the old machine still has its
files.

## Consequences

A failed Update, Recover or Reset leaves the computer asleep. Its next use tries the filling again, and fails without
harm for as long as storage is down. Calling the computer running again at that point, or making a new machine without
the mark, brings the loss back.
