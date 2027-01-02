# 0177. Missed schedule firings become one catch-up run, and schedules step minute by minute in the zone

- Status: accepted
- Code: `packages/core/src/routines/schedule.ts` (`nextFire`, `missedSince`), `packages/core/src/routines/store.ts`
  (`timeUsed`, `skipRun`, `update`)

## Context

Schedules are five-field cron expressions in the routine's time zone, fired by the bot's alarm, which can be down for a
while.

## Decision

Firings missed during an outage become one catch-up run that is told it is late. The next firing is found minute by
minute in the zone, so DST is exact: a skipped time fires once just after the jump and a repeated time fires only the
first time, skipping whole days and hours that cannot match.

Only the scheduled run uses up its time: it alone moves the routine to its next time, turns a reminder off and ends a
routine whose end date comes before the next time. A Test, an event, a run after another routine and a retry leave all
of that alone. Example: a routine is due at 9:00, and the owner presses Test at 9:00 and a few seconds, before the alarm
came. Every run used to move the routine on, so the 9:00 run was skipped without a word. A Test of a reminder for
tomorrow turned the reminder off. For the same reason a reminder that is off reads "Done" only when it ran at its time
or later. One that was tested and then paused reads "Paused".

An edit leaves that time alone too, unless it changes the schedule, turns the routine on or off, or moves the end date
to before that time. Example: the alarm is down from 9:00 to 10:00 and the owner renames the 9:00 routine at 9:30. Every
edit used to look for the next time from now, so the missed run was gone.

A routine that is created or edited so that its schedule has no time left is off at once: no alarm would ever come to
end it, so it would read "On" for good. It keeps why it is off, so a reminder that is turned on after its time reads
"Ended" and not "Paused". A bot that asks for such a schedule is told so and gets no routine. A routine that ends at
its last time gets a new version, so a save from an editor that was opened before is refused and does not turn it on
again.

A schedule's last time before the end date ends the routine, also when it only checked what the routine watches and
started no run; the chat then says what the check found and that it was the last one. A reminder that such a check ends
reads "Ended", because it never ran; one that ran reads "Done", also when it has an end date. A routine that also runs
after another one stays on until its end date, and a reminder with several times until the last of them. A time after the
end date does not count: a reminder for 9:00 and 21:00 that ends at 12:00 reads "Done" once it ran at 9:00.

An alarm can come after the end date for a time that lay before it. That run does not start, and the chat says so. For a
watched page it also says what changed. Example: the worker is down on the last day from 8:00 to 13:00, the end date is
12:00, and the price dropped at 9:00. The routine used to end without a word. The chat says so whatever ends the routine
first: a retry of an earlier run or an event can come before the alarm gets to the missed time.

A due firing that may not run (the plan has lapsed, the bot is paused or archived, a usage cap is reached) moves to the
next time all the same. The bot's alarm is set to the earliest due time, so one left in the past sets the alarm to now,
again and again. A routine that would end at that time, such as a reminder, ends there instead, and the chat says it was
missed and why: left on, it would look as if it were still to come. One that ran too often in the last minute is tried
again a minute later. Watched pages are not read while the bot's routines are off.

An event that reaches several routines goes on to the others when one fails. The sender then hears that it arrived and
does not send it again, so the failed routine's chat says it missed one. When every routine fails, the sender hears the
failure; most then send the event again. GitHub does not, so its event is noted in that case too. Only a routine that
matched and whose run was not recorded is noted: an account that never should have had the event hears nothing.

A notice wakes its bot, also one that the alarm writes. The chat shows only what an open bot has put in its view, and
most bots are closed, so a notice that is only stored would wait for the next message. Open lists of routines are told
at the same time, so one that just ended does not go on reading "On". They are also told when a run starts and when it
ends, in the chat or beside it, so a run does not go on reading "Queued" or "Running".

## Consequences

An outage never floods the owner with runs. Computing in UTC would fire at the wrong local time around DST changes.
