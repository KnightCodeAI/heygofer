# 0246. A computer whose save failed is not removed

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`sleepComputer`, `runJob`),
  `packages/core/src/computers/computer-state.ts` (`SAVE_AGAIN_MS`, `nextDue`)

## Context

A Docker computer that sleeps is removed (0020), so the save made just before is the only copy of the bot's work. When
that save failed, the error was logged and the computer was removed all the same. Example: the object storage is down
for ten minutes, the computer goes idle, and everything since the last save is gone. A provider that keeps memory loses
nothing, because its machine is only paused.

## Decision

When the save before a sleep fails, the computer stays on and the next try is five minutes later, whatever the reason to
sleep was: idle, too long awake, or no credit. Only a machine that its provider already took away is written off. "Stop
computer" whose save fails leaves the computer on as well. Recover and Reset do not save (0119) and still work.

## Consequences

While storage stays unreachable, computers do not sleep, and on a metered server the time past the last paid block is
free. The memory they take is the price of not losing work, and the log says why. Stopping after some number of tries
would bring the loss back for the longest outages, the ones where the most work is unsaved.
