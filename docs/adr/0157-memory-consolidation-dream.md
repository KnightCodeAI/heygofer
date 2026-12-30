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
It keeps its site when the sources that have one name the same site.

A note about a website is shown when that site is open. So two notes with the same words are duplicates only when they
are for the same site, a merged note keeps the site its sources name, and notes for two different sites are not merged.
The model is told which site a note is for, so that it does not take a note of one site as contradicted by another's.

The model can think for a minute, and the owner can correct a note meanwhile. So its plan is carried out only for notes
that are still as it read them: a merge with a source that changed, was let go or was deleted is dropped, and so is one
that would take the name of a note it does not merge. When any note changed or was added meanwhile, nothing is deleted
as contradicted: the model does not say which note contradicts, and that one may be gone. The next day's pass sees the
notes as they are then.

A note that waits for the owner's review still waits after Bring back: that button is not a review of its words. Its
item in the inbox goes when the note is let go, deleted or replaced by one that needs no review, and comes back with the
note.

The pass and bringing a note back both lock the bot's notes before they read them, so a save at the same moment waits
and then wins.

A note the owner brings back counts as written at that moment. Otherwise the next pass would find it older than the note
that had replaced it, and let it go again. The price is that words such as "next Tuesday", which are not turned into
dates, count from the new day. A note from outside text that still waited for the owner's review comes back waiting.

## Consequences

Memory stays short without escalating trust. Dropping the outside mark on merge would bypass note review.
