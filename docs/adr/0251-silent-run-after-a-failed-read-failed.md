# 0251. A routine run that stays quiet after it could not read an app is a failed run

- Status: accepted
- Code: `packages/core/src/routines/verdict.ts` (`noteAppRead`, `takeRunVerdict`), `packages/adapters/src/bots/lane.ts`
  (`tellUnread`, `lockSettling`), `readDone` in `packages/core/src/connectors/app-tools.ts` and `mcp-tools.ts`

## Context

A routine that finds nothing answers `PASS`, and nothing is shown. The model also answers `PASS` when it could not
look: the sign-in to Gmail has ended, the read fails, and the owner of "tell me about urgent mail" sees a quiet run
every morning and believes there was no mail.

## Decision

Each read of an app during a run is noted per app: that one worked, or the first reason one did not. A read that
worked outweighs those of the same app that did not, so a second try or a corrected question clears the first. When
the run's own answer is empty or `PASS` and an app has only failed reads, it is a failed run with those reasons, and
the chat and a notification say so. The notification is one that asks for the owner, since only they can sign in
again. A sentence written before a tool call is not an answer. `my_routines` refuses `nothing_new` in the same case,
so the model reports instead.

The notes are per app and not per run. "Look at my mail and my calendar" with a calendar that answers and a mailbox that
does not has not been done, and one note for the run would hide that.

A run that ends with a report is left as the model reported it. It may have done the task another way, such as in the
browser, and the owner can read what happened. The model marks it failed itself with `my_routines`, action `failed`.

The failed run is not tried again by itself. A sign-in that ended does not come back in a minute, and a read that
Composio refused because it was busy is already sent again inside the call.

Two processes can both follow a run to its end, when one stalls past its lease. The first takes the notes and the
verdict, so the second would find neither and show the run as fine. They take a lock on the run first, and the second
finds it settled.

## Consequences

The reasons are an app's own words, so they go to the owner and not to the model: the refusal names only the apps, and
the list of past runs says only that the run could not check everything.

A read that waits for the owner's approval counts as neither, and so does one the owner has blocked. A read of a page
or a file counts as neither too. Two connections of one app count as one: a mailbox that answers clears the other. A
run whose only read of an app was a wrong question, such as an id that does not exist, shows as failed when it says
nothing.
