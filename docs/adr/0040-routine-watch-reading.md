# 0040. Watched pages are read before the transaction, hop by hop, and baselined only once their run is taken

- Status: accepted
- Code: `packages/adapters/src/network/public-page.ts` (`readPublicPage`), `packages/adapters/src/bots/routines.ts`
  (`fireDue`, `fireIn`)

## Context

A watching routine reads a public page and fires when what it watches changed. Reading takes network time, redirects
can point at private addresses, and a run can be held back (plan, pause, cap).

## Decision

- Redirects are followed manually, one hop at a time, so each hop gets the same public-address check as the first.
  A name is checked when the connection resolves it. An address written as an IP is never resolved, so it is checked
  before the request.
- Pages are read before the claiming transaction, so no row lock waits on the network; each reading keeps the watch it
  was read for, and a watch changed meanwhile is read again.
- The new reading becomes the baseline only in `admitted`, once the run is taken; a held-back run leaves the change to
  be found at a later check.

## Consequences

No redirect reaches a private address, locks stay short, and a change is never swallowed by a run that did not start.
Following redirects automatically, reading inside the transaction, or saving the baseline before admission each
breaks one of these.
