# 0119. Update saves first, waking a sleeping machine; Recover and Reset do not save

- Status: accepted
- Code: `packages/core/src/computers/maintenance.ts` (the `update`, `recover` and `reset` branches)

## Context

Update rebuilds the computer on the current image from the last save. A machine whose provider keeps memory while
asleep (E2B's pause) holds everything since its last save in that memory, not on disk in a save. Example: the bot
edits files, the computer sleeps with memory kept, the owner presses Update. Rebuilding straight away restores the last
save and the edits are gone.

## Decision

Update saves when the machine is running, and when it is asleep with memory kept it is woken (`steps.wake`) and saved
before the rebuild. A computer whose files were not put back is neither woken nor saved (0256). Recover and Reset
destroy and provision without a save: a broken computer cannot be saved, and Reset exists to discard unsaved changes.

## Consequences

Update on a sleeping machine costs a wake. Skipping the wake for a sleeping machine, or adding a save to Recover,
either loses work or makes Recover fail on the computers it exists for.
