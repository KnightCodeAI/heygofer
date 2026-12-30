# 0249. The bot alarm ends first for a closed account, then fires due routines, wakes the bot and re-arms

- Status: accepted. Supersedes 0228
- Code: `apps/worker/src/jobs.ts` (`jobHandlers`, `bot-alarm`)

## Context

The `bot-alarm` job runs on any worker, but the bot may be held by another process. Due routines become inputs that
whichever process opens the bot takes; the holder re-arms the alarm from its wake.

The alarm of a closed account can still come due: its bots and routines stay until the deletion is finished, which can
take days when an outside service refuses (ADR 0058). A bot of a closed account never starts, so the wake threw, and
the job was tried again every six hours for good.

## Decision

1. `isDeleted` first. For a closed account the job ends there and is not armed again. No step goes above it: `fireDue`
   would start routines, and the stuck check would write to an owner who is gone.
2. Then `fireDue`: due routines' inputs are committed before the wake, so the process that opens (or already holds) the
   bot finds them.
3. Then the stuck check, then `runner.wake`, which resumes the harness here or lets the holder resume it.
4. `rearmBot` last, whether or not the wake changed anything, because the bot may run elsewhere and this process cannot
   see its new deadline.

## Consequences

Routines are never fired after the wake they should have ridden on, and the alarm of an open account is never left
unarmed. Swapping `fireDue` and the wake delays due routines to the next alarm; making `rearmBot` conditional on a local
wake loses the alarm for bots held elsewhere.
