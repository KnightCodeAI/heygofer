# 0157. Daily consolidation merges notes without laundering their origin

- Status: accepted
- Code: `packages/core/src/memory/dream.ts` (`dream`, `mergedKeeps`), `absoluteDates` and `NotesStore.bringBack` in
  `packages/core/src/memory/notes.ts`

## Context

Notes accumulate duplicates, contradictions and relative dates. Consolidation uses a helper model.

## Decision

Once a day, when enough runs finished, a pass lets go of ended notes, rewrites relative dates as absolute, keeps the
newest of exact duplicates and asks the model to merge and drop contradicted notes. The model call runs outside any
transaction. A merged note keeps the newest owner quote, an end day only when every source had one, and the outside
mark when any source had it, so merging never makes a borrowed fact look like the owner's or a passing one permanent.

The model can think for a minute, and the owner can correct a note meanwhile. So its plan is carried out only for notes
that are still as it read them: a merge with a source that changed, was let go or was deleted is dropped, and so is one
that would take the name of a note it does not merge. The next day's pass sees the notes as they are then.

A note the owner brings back counts as written at that moment. Otherwise the next pass would find it older than the note
that had replaced it, and let it go again.

## Consequences

Memory stays short without escalating trust. Dropping the outside mark on merge would bypass note review.
