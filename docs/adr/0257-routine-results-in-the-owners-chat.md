# 0257. A routine's words go to the owner's own chat, and never take that chat over

- Status: accepted
- Code: `packages/core/src/channels/owners-chat.ts`, `packages/adapters/src/channels/routine-chat.ts`,
  `routineAsked` in `packages/core/src/channels/replies.ts`, `noteCard` in `packages/adapters/src/bots/actions.ts`

## Context

A routine's report stood only in the app. Someone who talks to their bots in Telegram never saw what a routine found,
that it waited for a yes, or that it was paused.

## Decision

1. The words go to one chat: the direct chat the owner wrote from last (`channel_links.last_heard_at`) that belongs to
   this bot or to no single bot. A report can hold words from a mail or a web page, so it never goes to a room, a mail
   address or an API task. A chat linked before this record has no time yet and gets nothing until the owner writes in
   it: an old link may be a chat they left.
2. WhatsApp takes free text only within 24 hours of the person's last message. After that the next chat is used.
3. In a chat shared by several bots, the message starts with the bot's name, and the owner's next words go to that
   bot, unless another bot talked there in the last two minutes or still owes an answer there. Otherwise a routine that
   ends while the owner talks to Ada would get the words meant for Ada. For the same reason an ordinary answer counts as
   talking there, but only for the bot the owner wrote to last.
4. A routine's card in such a chat asks for "Cleo, yes", in the text and on the buttons. A plain "yes" goes to whoever
   talked last, so it could approve a card the owner was not looking at.
5. A result waits for the end of quiet hours and is then sent by a `chat-reply` job. A card or a notice that something
   stopped is sent at once, as its push notification is.
6. Nothing is sent for a quiet run or a Test. When the owner's own message joined the run and its chat already got the
   same answer, it is not sent there twice.
7. What a bot says after the yes goes to the chat that was asked. The row that remembers the chat is stored under the
   card (`routine-card:<card>`), not under the run, because the run has ended by then.
8. A card of a run beside the chat keeps the outside marks as a card of the chat's own turn does (ADR 0255). The turn
   after the yes is a turn of the chat, and it goes on with what the run had read.

The switch is one for the account, on unless turned off, next to the linked chats it is about.

## Consequences

A report is sent right after the run is stored, at most once, as every chat answer is: a server that dies between the
two leaves it in the app only. A delivery the chat app refuses is said once in the app.

Sending to every linked chat, or to the newest link of any kind, brings mail text into rooms.
`apps/api/test/routines-in-chat.test.ts` holds these cases.
