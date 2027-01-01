# 0246. A computer whose save fails stays awake for up to a day before its work is given up

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`staysUnsaved`, `tellLoss`, `sleepComputer`, `runJob`,
  `ensureRunning`), `packages/core/src/computers/computer-state.ts` (`noteUnsaved`, `noteSaved`, `noteLoss`,
  `nextDue`), `packages/core/src/computers/workspace.ts` (`saveWorkspace`)

## Context

A Docker computer keeps nothing when it stops (0020): its container is removed and a wake restores the last save. When
the save before a sleep failed, the error was logged and the container was removed all the same. Example: a bot works
for a day, the disk of the storage is full, the computer is idle for ten minutes, and the day's work is gone. Nobody
was told.

## Decision

- After a failed save, a computer that keeps nothing stays awake. It tries again every ten minutes, until 24 hours
  after the first save that failed (`unsaved_since`). Then it sleeps without a save the next time it is idle and two
  tries in a row have failed. Work that runs at that moment is not cut off. Using the computer does not move the limit:
  with a routine every hour and a storage that stays broken, it would never sleep.
- `unsaved_since` goes only when a save works, not when the computer sleeps or a stop of it fails. A save that failed
  because the machine is gone does not set it, since it says nothing about the storage. When the last loss is more than
  a day ago, it removes an old one, which would otherwise count for the next failure. On a storage that stays broken,
  each later use therefore ends in a sleep ten minutes after its first idle moment, instead of another day awake. The
  second try is for a storage that works again: one save that fails by chance would lose the work.
- A save that fails more than a day after the last loss (`lost_at`), with no failed save in between, begins a new day.
  It counts from the loss, not from the moment the owner could be told, which may be the next start weeks later.
  Example: work was lost on the 1st, the storage was repaired, and nobody used the computer until the 22nd. A short
  outage on that day has nothing to do with the first one. A computer that is used every few days on a storage that
  stays broken is therefore awake for a day after each use, and says so each time.
- A try counts as the one before when it was due less than an hour ago (`LAST_TRIES_MS`). "Not used since" would not do:
  an open screen counts as use, so a tab left open would earn one more try for ever.
- Once the work is given up (`save_given_up`), it stays given up until a save works or the loss was handled. Example:
  the machine can't be stopped, and the job tries again later and later, at last after more than two hours. Without the
  mark that try would count as a first one, the computer would be paid for ten more minutes, and so on without an end.
  The mark holds the time of its try (`save_again_at`), so one that an older release left behind counts for nothing. It
  goes when a bot gets the computer or the computer runs again after a Stop: new work has its own tries.
- A failed save counts only when no save has worked after it. An older release that runs beside this one, or for a while
  after a way back, saves without removing the marks, so they are compared with the time of the last save.
- It sleeps at once when there is nothing to keep or nothing to pay with: the machine is gone (`provider.reconnect`
  says so), its files were never put back (0256), so no save of it can work, or the spending limit is reached. The
  supervisor says "gone" only when Docker answers that there is no such container or that it does not run. Any other
  answer is an error, and the computer waits.
- A Stop follows the same rule: a failed save leaves the computer on, with its holds and its reserved time. A second
  press within the ten minutes is not the second try. Past the day the chat says that the computer did not stop, since
  nothing else would.
- A Stop that waited while the computer saved itself and slept finds it stopped and saves nothing: a save of a removed
  container fails, and the owner would be told of a loss that never was.
- Whether there is something to save is decided at the first try of a job, not at the press, and stored in the job
  (`running`) in the same transaction as the state `maintenance`. Between the press and the first try the computer can
  fall asleep, or finish starting and get new work. A later try finds `maintenance` and uses what is stored.
- Nobody gets the computer while its state is `maintenance`, also not a bot that began to wait before. A job that failed
  stays in that state until its next try. A start in between would put the last save over newer files, or its new work
  would be lost at that try.
- A Stop whose machine does not stop is over. The computer is running again with its holds, as before the press, and the
  owner sees that and can press again.
- A Stop stores the computer as stopped only once the provider has stopped it. A computer stored as stopped while its
  container runs would get its last save put over newer files by the next start.
- The owner is told in the chat of the bot that used the computer last, or of another one when that bot is archived:
  when the tries begin, when a save works again, and each time work is lost. A notification comes with the first failure
  and with lost work, for lost work at most once a day.
- `save_again_at` says that this machine holds work whose save failed. It goes when a save works or when the owner has
  been told of the loss, so the loss is told also when the process dies between the two, and when the next start finds
  the machine gone. When the message could not be written to the chat, `loss_untold` stays, and the loss is told at the
  next start or sleep, also after a save that worked, and together with a newer loss if there is one. A mark of its own,
  because `save_again_at` would make the new machine look like one whose save failed.
- A save first writes an empty object, `probe`, next to the computer's saves. The export closes every bot's browser, so
  it must not start while storage takes no writes. The object has a name of its own: on a storage that is slow to show
  an overwrite, a piece written over it could be read back empty. What a failed save stored is deleted, since the tries
  would pile it up.
- The wait only moves the sleep. Holds still run out in time and computer time is still paid in blocks.

A provider that keeps memory while asleep (E2B) is not part of this: it is paused without a save, and a Stop whose
save fails now pauses it too.

## Consequences

The rule of 0014, that no failure leaves paid compute running, has one exception, and it ends at the first idle
moment after a day. For that day the owner cannot stop such a computer from the app: a second press of Stop does not
discard the work, because it is easily pressed twice by mistake.

Past the day, and for a day after each loss, two saves that fail ten minutes apart lose the work of that use. While
storage is broken, a computer that is used again within ten minutes of each try, and for an hour or so each time, gets
one more try at every pause and stays on. It is in use most of that time anyway.

When storage takes the small write but not the rest of the save, each try closes the browsers. At that time nobody
uses the computer, or only a viewer does, or the owner pressed Stop.
