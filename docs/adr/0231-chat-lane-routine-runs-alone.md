# 0231. A routine run in the chat starts only when the bot is idle and has its wake to itself

- Status: accepted
- Code: `packages/adapters/src/bots/routines.ts` (`fireIn`, `routineWaits`, `routineStarting`, `routineInputAdmitted`,
  `fireDue` handover), `packages/adapters/src/runs/wake.ts` (`submitInput`, `whenBusy: "idle"`, `lastInputNoted`),
  `packages/adapters/src/bots/host.ts` (`onWake`), `packages/adapters/src/bots/lane.ts` (`answersOwner`)

## Context

The harness runs with `followUpMode: "all"`, so every follow-up queued while the bot is busy goes into one turn. The end
of a wake credits everything to the routine in `routine_input`: the last reply becomes its report, run card, page
widgets and `hand_to` text, and the wake's usage is charged to it. Example: the owner's long job runs, routine "Inbox
sweep" fires and waits, the owner sends "What is two plus two?" as a follow-up. Both are placed in one turn; the reply
"It is 4." was recorded as the sweep's report and the sweep's card stayed empty.

## Decision

1. A chat-lane routine input is queued with `whenBusy: "idle"`: it stays in `bot_inputs` while a run is under way and is
   submitted with the engine's `whenBusy: "reject"`, so it can only start a run of its own.
2. Its start-time state (outside marks, `owner_request`, `routine_input`) is written when it is submitted, not when it
   fires, so the turn that was running is not charged or marked for it.
3. While `routine_input` is set, follow-up inputs and other routines wait in `bot_inputs`; the owner's steers still join
   the running turn, while other chats wait for a turn of their own (ADR 0255). When the bot goes idle with inputs
   waiting, `onWake` wakes the bot so they are taken. It does not wait for that wake (`wakeBot`): it waits for the bot
   to open and would deadlock inside the `onWake` that opening awaits.
4. The five-minute handover rewrites the waiting input to a steer, which joins the running turn on purpose, unless that
   turn answers a room, a mail or an API task.
5. What the owner writes while the routine's turn runs, in the app or in their own direct chat, is noted with the
   routine (`typed` in `routine_input`). When both were settled with the same answer, that answer is the owner's: it is
   no report, so it goes to no widget, no chained routine and no bot or group the routine hands on to, and its
   notification is one of a reply. A failed read of that run is still told. Example: the routine reads the inbox, the
   owner asks "What is on at 3?", and the turn ends with "A dentist appointment at 3." In the handover of point 4 the
   owner's message came first, and the answer stays the routine's report.
6. The engine starts a run before `routine_input` is stored, and a run can end first: a model that refuses at once, on a
   slow database. So the end of a wake, and a tool that asks which run it is in, wait until the last submitted input is
   noted. Without that wait the routine is never ended, and every later routine of the bot waits behind it.

## Consequences

A routine's report, card, widgets, chain hand-off and usage come from its own turn. Input the owner queued behind it is
answered in the next turn. Submitting routine inputs as plain follow-ups again, or writing `routine_input` at fire time,
brings the mixing back; nothing but `apps/api/test/routines.test.ts` ("gives a routine that waited behind a long turn
its own turn") catches it.
