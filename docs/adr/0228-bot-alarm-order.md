# 0228. The bot alarm fires due routines before waking the bot and re-arms after the wake

- Status: superseded by 0249
- Code: `apps/worker/src/jobs.ts` (`jobHandlers`, `bot-alarm`)

## Context

The `bot-alarm` job runs on any worker, but the bot may be held by another process. Due routines become inputs that
whichever process opens the bot takes; the holder re-arms the alarm from its wake.

## Decision

1. `fireDue` first: due routines' inputs are committed before the wake, so the process that opens (or already holds)
   the bot finds them.
2. Then the stuck and coding checks, then `runner.wake`, which resumes the harness here or lets the holder resume it.
3. `rearmBot` last and unconditionally, whether or not the wake changed anything, because the bot may run elsewhere and
   this process cannot see its new deadline.

## Consequences

Routines are never fired after the wake they should have ridden on, and the alarm is never left unarmed. Swapping
`fireDue` and the wake delays due routines to the next alarm; making `rearmBot` conditional on a local wake loses the
alarm for bots held elsewhere.
