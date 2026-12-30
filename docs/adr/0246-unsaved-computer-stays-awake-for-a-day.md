# 0246. A computer whose save fails stays awake for up to a day before its work is given up

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`staysUnsaved`, `sleepComputer`, `runJob`, `computerAlarm`),
  `packages/core/src/computers/computer-state.ts` (`noteUnsaved`, `nextDue`),
  `packages/core/src/computers/workspace.ts` (`saveWorkspace`)

## Context

A Docker computer keeps nothing when it stops (0020): its container is removed and a wake restores the last save. When
the save before a sleep failed, the error was logged and the container was removed all the same. Example: a bot works
for a day, the disk of the storage is full, the computer is idle for ten minutes, and the day's work is gone. Nobody
was told.

## Decision

- After a failed save, a computer that keeps nothing stays awake. It tries again every ten minutes, until 24 hours
  after its last use, or after the end of its two hours when only a viewer holds it. Then it sleeps without a save.
- It sleeps at once when there is nothing to keep or nothing to pay with: the machine is gone (`provider.reconnect`
  says so), or the spending limit is reached.
- A Stop follows the same rule: the first failed save leaves the computer on, with its holds and its reserved time.
- The owner is told in the chat of the bot that used the computer last, and by a notification: once when the tries
  begin, and once when the work is given up. The chat also says when a save works again.
- A save first writes an empty object where its first piece goes. The export closes every bot's browser, so it must
  not start while storage takes no writes. What a failed save stored is deleted, since the tries would pile it up.
- The wait only moves the sleep. Holds still run out in time and computer time is still paid in blocks.

A provider that keeps memory while asleep (E2B) is not part of this: it is paused without a save, and a Stop whose
save fails now pauses it too.

## Consequences

The rule of 0014, that no failure leaves paid compute running, has one exception, and it ends after a day. For that
day the owner cannot stop such a computer from the app: a second press of Stop does not discard the work, because it
is easily pressed twice by mistake.

When storage takes the small write but not the rest of the save, each try closes the browsers. At that time nobody
uses the computer, or only a viewer does, or the owner pressed Stop.
