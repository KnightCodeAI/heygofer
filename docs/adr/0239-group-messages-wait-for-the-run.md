# 0239. An owner's message in a group waits for the run, and Stop takes the group's lease away

- Status: accepted
- Code: `packages/adapters/src/bots/groups.ts` (`postToGroup`, `answerGroup`, `stopGroup`),
  `packages/core/src/groups/turns.ts` (`ask`, `take`, `requestTurn`), `apps/api/src/sockets/ui-socket.ts`

## Context

One process at a time answers in a group, held by a lease. A message sent meanwhile was confirmed and then dropped,
because its own run could not take the lease. Stop was shown in a group and did nothing. A member whose model failed
left no trace in the chat.

## Decision

- The owner's message is stored first, marked `waiting`, and confirmed only then. Whoever holds the lease takes waiting
  messages before each turn, and looks once more after it lets the lease go, so one that came in between is not missed.
- A bot is never given a message that still waits: the run has to decide who answers it first.
- A message is stored once per request id, since the live connection sends an unconfirmed one again.
- A turn records the last message its member was given (`seen`). The next turn starts after that of the last turn it
  answered, with at most the newest 100 messages. It does not start after the member's own last message, which can be
  newer than a question it never saw (a routine's report, for one).
- Every write of a run checks its lease in the same transaction (`GroupTurns`' guard). Stop deletes the lease, drops the
  waiting messages, cancels the open turns and says so in one transaction. So nothing is written after a Stop, and a
  stopped run cannot touch the turns of the next one.
- Stop and every write of a run take the lease row first, so they never wait for each other further on. After it, Stop
  takes the group's message lock before any row, since an owner's message holds that lock when it looks at a row with
  the same request id. Stop cancels turns only when it ended a run, so pressing it as a new run starts leaves that run
  alone.
- The run also checks its lease every second, on whichever process it is, and then drops the model call.
- After a Stop, a bot that is asked again still sees the question that was stopped, with the Stop after it: "shorter,
  please" needs it.
- A member that could not answer is named in the chat, and the next one goes on.

## Consequences

A run that writes to the group outside `GroupTurns` would bypass the check. A message that a run took is not answered if
its process dies; one that still waits is answered with the next message in that group.
