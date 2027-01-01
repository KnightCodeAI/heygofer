# 0257. A routine's words go to the owner's own chat, and never take that chat over

- Status: accepted
- Code: `packages/core/src/channels/owners-chat.ts`, `packages/core/src/channels/taps.ts`,
  `packages/adapters/src/channels/routine-chat.ts`, `waitForCards` in `packages/core/src/channels/replies.ts`,
  `noteCard` in `packages/adapters/src/bots/actions.ts`

## Context

A routine's report stood only in the app. Someone who talks to their bots in Telegram never saw what a routine found,
that it waited for a yes, or that it was paused.

## Decision

1. The words go to one chat: the direct chat the owner wrote from last (`channel_links.last_heard_at`) that belongs to
   this bot or to no single bot. A report can hold words from a mail or a web page, so it never goes to a room, a mail
   address or an API task. A chat linked before this record has no time yet and gets nothing until the owner writes in
   it: an old link may be a chat they left.
2. WhatsApp takes free text only within 24 hours of the person's last message. After that the next chat is used.
3. In a chat shared by several bots, the message starts with the bot's name, and the owner's next words go to that bot,
   unless another bot talked there in the last two minutes, still owes an answer there or has a card waiting there.
   Otherwise a routine that ends while the owner talks to Ada would get the words meant for Ada. What is older than a
   day holds the chat no longer: an approval has expired by then, and a row that lost its answer must end some time. For
   the same reason an ordinary answer counts as talking there, but only for the bot the owner wrote to last.
4. A button carries the id of its card and the number of the choice (`<choice>:<card>`, `taps.ts`), so a tap answers
   that card, whichever bot has the chat, and an ended card says so and tells the bot nothing. Names are for typed
   answers: every card in a shared chat asks for "Cleo, yes", in the text and on the buttons. A yes or no button from
   before this does nothing.
5. A typed yes or no approves something only when nothing else can be meant, because it can send a mail or spend money.
   The card must have been shown in this chat: a card that stands only in the app is not what the owner answers here.
   When two bots wait, the owner is asked which one, with what each waits for. When one bot has two cards here,
   questions count too, the owner is asked to use the buttons. When anybody said something after the card, a bare "yes"
   may be for that ("Shall I also check the wind?", or a routine's "Shall I book it?"). So `channel_links.yes_for` names
   the card that a typed "yes" answers. Showing a card sets it, once the chat app took the message: a card that did not
   arrive is not one the owner says yes to. While the message is on its way, a mark of its own stands there, and the card
   takes its place only if that mark is still there, so words that came in between are not missed. Words of the owner or of any bot there clear it, except the words of the
   turn that asked (`run:<submission>`), which bots often write beside a card. With it cleared, the owner is told 'To
   approve "…", reply "yes" once more', which sets it again in the same way, so the next "yes" counts. A command such as /status changes
   nothing. The answer to one of two cards clears it: the bot goes on in a new turn, and its words there may ask
   something else. Comparing times instead took the bot's words of the same turn for something else, or missed those of
   other turns.

   The bot's name says which bot, not which question: "Ada, yes" after Ada or anybody else said or showed something is
   asked about too. That costs one more message when two bots wait. Marks that outlived the words of other bots were
   tried: a "no" that asked which card was meant left a mark that took the next "yes", and so did a card that the
   question had not named.

   A "no" is remembered as a no (`no:<card>`). The owner is told how to decline, and a "yes" after that starts at the
   question how to approve. Kept as one mark for both, "no" and then "yes, that one" sent the mail the owner had
   refused. A "no" may start a longer reply ("No, send it to Eve instead"): the card is declined, and the bot gets the
   words. When it is not certain that the card is meant, the bot only gets the words, and the card stays.
6. A result waits for the end of quiet hours and is then sent by a `chat-reply` job. The job chooses the chat again:
   overnight the owner may have given that chat to another bot, linked another app, or turned the switch off. A card or
   a notice that something stopped is sent at once, as its push notification is.
7. Nothing is sent for a quiet run or a Test. When the owner's own message joined the run and its chat already got the
   same answer, it is not sent there twice.
8. What a bot says after the yes goes to the chat that was asked. The row that remembers the chat outlives the run that
   asked. For a routine it is stored under its report and the card (`card:<report>:<card>`), which also tells which
   cards the report's words stand beside. When a bot answers the owner's message with words and a card, the same row is
   changed in place: it loses its message and its run, keeps its cards, and gets a new name and time. In place, because
   a yes that is admitted at that moment waits for the row's lock and must find it again. A new name, because the job of
   a held-back answer and the search for voice notes go by it: with the old one, the second answer replaced the first,
   and a voice note came twice. The owner may answer several cards before the bot comes to rest. Each answer starts a
   turn of its own, and the row goes through them in order: `submission_id`, `card_run`, then `later_runs`. With room
   for one, the turn in the middle never reached the chat.

The switch is one for the account, on unless turned off, next to the linked chats it is about.

## Consequences

A report is sent right after the run is stored, at most once, as every chat answer is: a server that dies between the
two leaves it in the app only. A delivery the chat app refuses is said once in the app.

Sending to every linked chat, or to the newest link of any kind, brings mail text into rooms.
`apps/api/test/routines-in-chat.test.ts` holds these cases.
