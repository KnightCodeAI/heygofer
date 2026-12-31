# 0015. A computer's archive is the truth; snapshots and pauses are fast paths

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`start`, `sleepComputer`, `coordinatorOf`)

## Context

A computer can come back three ways: the provider resumes a paused machine with its memory; the provider restores a
snapshot of a save; or a fresh machine is filled from the sealed archive of the newest save. Snapshots can expire or
break, and the provider may not keep them.

## Decision

- Waking tries resume, then the snapshot of the newest completed save, then a fresh machine from that save's archive. A
  failed snapshot restore falls through to the archive of the same generation. A computer whose files were not put back
  is not resumed: its machine is destroyed first (0256).
- A save always uploads the archive; recording a snapshot is attempted after it and its failure is ignored.
- Sleeping saves first unless the provider pauses with memory: saving closes every browser, while a pause keeps open
  tabs and sign-ins as they are.

## Consequences

A lost or broken snapshot never loses work. Saving before a memory-keeping pause would close the owner's tabs for no
gain; skipping the archive and relying on snapshots would lose a workspace whenever the provider drops one.
