# 0255. A turn of the chat answers one reader

- Status: accepted
- Code: `packages/adapters/src/channels/turn-chats.ts` (`waitsForOtherChat`, `noteWhoSpeaks`),
  `packages/adapters/src/channels/turn-marks.ts`, `packages/core/src/channels/card-turns.ts`,
  `packages/core/src/channels/replies.ts` (`readerOf`, `readersOf`, `waitingChats`),
  `packages/adapters/src/runs/wake.ts` (`submitInput`, `takeStored`), `packages/adapters/src/bots/host.ts` (`onWake`)

## Context

All of a bot's chats share one conversation, and the engine puts a message that arrives during a turn into that turn.
The turn has one answer, and every chat whose message is in it gets that answer. Example: the owner asks "When is my
dentist?" in a private chat, and somebody writes "When is lunch?" in a room a moment later. The room was sent "Your
dentist is at three." The lines the bot says between its steps went to every chat that waited for anything, too.

## Decision

A turn has one reader. The app and the owner's own direct chats are one reader, "owner", because only the owner sees
them. Every room is a reader of its own, and so is each mail address, each task sent through the API, and each other bot
that asks for something, because it may pass the answer on to a room.

1. An input whose reader is not the running turn's waits in `bot_inputs`, as a routine does (ADR 0231), and starts a
   turn of its own when the bot goes idle. An input of the same reader still joins the turn.
2. Input of a reader that is not the owner also waits when an earlier input already waits, so a busy room cannot keep
   the others out. The owner may: as long as they keep writing into their own turn, a room waits.
3. Whether the bot is idle is decided once. An input that was judged to start a turn is submitted with `whenBusy:
   "reject"`. When a turn began in between, it is judged again.
4. A message that a failed run left in the engine's inbox would join the next turn, whoever's that is. When the next
   input has another reader, the kept messages get a turn first. A failed run goes on with a backup model in a step of
   its own between inputs, so nobody's message is judged before the continued run has its reader.
5. Lines between steps go only to the chats whose messages are in the turn, and only for the chat's own turn, not for a
   helper's.
6. The outside marks are set when an input is submitted, not when it arrives. Otherwise a stranger's message that waits
   would mark the owner's running turn, and the owner's message that waited behind a room's would run under the room's
   marks. The marks of a turn go only when the engine has no turn: the bot's stored state still says "idle" for a moment
   after a turn began, and the owner's next words must not clear the mark of what they forwarded into it. A message
   that a failed run left waiting keeps them, too. The owner's words are noted for the approval check at the same
   moment, so words that wait never count for the stranger's turn before them. Whether another bot asked is noted then
   as well, and forgotten when anybody else's input begins a turn.
   All this takes the lane's lock, as a routine that starts does, so a routine that starts beside the chat at that
   moment keeps its marks.
7. When an input waited for a turn that has ended by now, the inputs after it wait too, until all are taken in their
   order again. Otherwise a later message could start a turn before an earlier one. The bot stays open until the end of
   a turn is worked through and while it takes a message, and a shutdown waits up to ten seconds for both. A worker that
   starts takes messages that waited for up to a day. Not covered: an api that crashes in the seconds between a turn's
   end and the next message. That message then waits until the bot is woken again.
8. Waiting messages are taken as soon as the turn's answer is sent. The notes and the skill review of a turn come after
   that, by themselves. They read only up to that turn's last entry and keep its outside mark, so what a room says next
   is never noted as the owner's words.

9. A card keeps the marks of the turn that asked, also those the turn got after it asked, and those of a routine that
   runs beside the chat. The turn that goes on after the card's answer starts from clean marks and gets these. The kept
   marks go when that turn is admitted or the card ends. A note about a card nobody kept marks for changes none, so no
   turn loses a mark it would have had.
   The turn gets the computer when the owner allowed that very card, or when the turn that asked already had it. A turn
   that joins marks from two turns has the computer only if both had it: a "Yes" that also answers a stranger's question
   must not give the stranger the computer.
   A card that the owner's press on a page or in an app's panel asks for belongs to no turn. It gets clean marks, not
   those of the turn that happens to run.
   Cards that waited when the marks per card came in have none. The migration `0080_cards_before_kept_marks` treats each
   as asked by somebody else, because nothing says who asked. The bot asks once too often for the owner's own.
   The owner may also answer a question in words, in the app or in their own direct chat. Those words are stored
   together with the answer and name the cards they answered (`answers`), so their turn gets these marks, too.
10. A note that carries what a tool answered marks its turn as one that read outside text (`carries`). It has no
    `outside`, which would make the owner's own request count as somebody else's.
11. When a mark is cleared, the last entry of its turn is kept (`marked_until`). A notes pass that has not read past
    that entry counts as outside, whichever of the two came first. The entry that starts a routine's run counts as
    words, too: a run that fails before the bot answers leaves only that.

## Consequences

The owner waits for a room's turn to end before their own message is answered, and a room waits for the owner's. Both
can take longer than before. Mails and API tasks get a turn each. `/stop` ends the running turn, and the chat messages
that waited run after it; words typed in the app that waited are listed as "Stopped before reading", as before.

Joining turns again for speed, or sending a turn's text to every waiting chat, brings the leak back.
`apps/api/test/channels.test.ts` ("each only its own answer and progress") catches it.
