# 0256. A computer whose files were not put back is never saved, woken or called running

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`provisionUnfilled`, `isUnfilled`, `fill`, `start`, `awake`,
  `putAway`, `runJob`, `saveComputer`), `packages/core/src/computers/maintenance.ts` (`steps.provision`),
  `packages/core/src/computers/workspace.ts` (`UnreadableSave`), `packages/core/src/computers/save-coordinator.ts`
  (`giveUpUnreadable`), `packages/core/src/computers/computer-state.ts` (`noteUnfilled`, `noteRunning`, `noteFilled`),
  migration `0078_running_computer_is_filled`

## Context

A new machine starts empty and is then filled from the last save. The filling can fail: storage does not answer, the
import breaks off, or the process dies. What was left then looked like the owner's computer. Two ways to lose files:

- The owner pressed Reset while storage was down. The old machine was gone, the new one was empty, and it was marked
  running. Ten idle minutes later its save became the newest one. Every later start takes the newest save, so the
  owner's files were in an older one that nothing restores.
- On a provider that keeps memory (E2B), a start failed the same way, and the empty machine was paused. The next use
  resumed it, still empty, and the next Update saved it.

## Decision

- The computer is marked `unfilled` just before an empty machine is made. The mark is taken off once the files are back.
  It is in the database, so it outlives a process that dies between the two.
- A marked computer is never saved: `saveComputer`, which every save goes through, refuses it.
- A marked computer is never resumed. The next start destroys the machine and fills a new one from the last save. An
  Update of a sleeping one does not wake it to save it.
- A start or a job that ends with the mark still on removes the machine, and the computer is stored as stopped, not
  running. A paused empty machine would be destroyed by the next start anyway.
- The mark is a name made for one attempt, and only that attempt takes it off. When a process lost its lease and another
  one starts the same computer, the first cannot clear the mark of the second, and does not call the computer running
  while a mark is there. Setting a mark and calling the computer running wait for each other (`noteUnfilled`,
  `noteRunning`): the trigger below removes every mark, so one set between the check and the write would be lost.
- The database takes the mark off when the computer's state becomes `running` (a trigger). A release from before this
  mark fills and uses a computer without knowing of it. After a rollback, the mark would still be there when this
  release comes back, and the next start would destroy days of good work. The id of the machine cannot tell: such a
  release resumes the same machine.
- A save that can't be read (a piece is missing or does not match its seal) is told apart from storage that does not
  answer. Only for the first is the computer marked `save_unreadable`, and the pane then says so and offers Reset. A
  Reset of such a computer reads the saves from the newest on, gives up those that can't be read, and restores the first
  that can, or starts empty. When storage does not answer meanwhile, it stops and gives nothing up. No other start or
  job goes back to an older save or starts empty by itself.
- Such a Reset gives saves up only when the owner pressed it in a dialog that said so (`giveUpSaves`), and only when
  storage holds something of this computer. A changed bucket, address or prefix answers "not found" for everything, and
  every save would be given up for a mistake that can be put right.
- While the last save is known to be unreadable, a start reads that save first and makes no machine for it.

The mark is set after the old machine was destroyed, not before: when destroying fails, the old machine still has its
files.

## Consequences

A failed Update, Recover or Reset leaves the computer asleep. Its next use tries the filling again, and fails without
harm for as long as storage is down. Each try makes a machine and removes it. Calling the computer running again at that
point, or making a new machine without the mark, brings the loss back.

A computer that an older release already left empty has no mark: one that is awake when this is deployed, a paused one
on E2B, and one whose filling that deploy breaks off. They cannot be told from a good one and are saved and resumed as
before.

A save that is given up is stored as `failed`. Its pieces stay in storage.
