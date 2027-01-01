# 0248. A chat message is heard once, and a delivery that comes meanwhile is asked to come again

- Status: accepted
- Code: `packages/core/src/channels/heard.ts` (`hearOnce`), `packages/adapters/src/bots/channels.ts` (`channelToBot`),
  `packages/core/src/channels/inbound.ts` (`receiveMail`), `packages/core/src/channels/mail.ts` (`recordMailRoute`),
  `apps/api/src/app.ts` (`heardOrBusy`, `/hooks/imessage`), `apps/api/src/server.ts` (`stop`),
  `packages/adapters/src/channels/discord-gateway.ts` (`holdDiscordGateway`),
  `packages/adapters/src/providers/messaging/imessage/photon.ts` (`read`)

## Context

A chat app that gets no answer to a webhook in time sends the message again. The files of a message are fetched, and
voice notes transcribed, before the answer goes out. Example: a voice note takes 25 seconds, Photon stops waiting after
20 and sends it again, and the bot's library gets the file twice and the transcription is paid twice.

The row in `channel_replies` cannot remember this. It means that a chat waits for an answer, so it goes when the answer
is sent, and while it is there the chat gets the bot's progress lines.

Photon also answers 409 or the like with `Retry-After` while a photo is still uploading. A photo read too early was kept
without its type, or not at all.

## Decision

- `chat_messages_heard` holds the messages an account's bots have heard, for eight days, which is longer than the chat
  apps deliver again (WhatsApp: seven days). The key is the request id. For mail it names the bot, because one mail to
  two bots is two messages to hear.
- While a server reads a message, its row has a time, one minute ahead and pushed on every 20 seconds. Example: the
  server stops halfway. After a minute the time has passed, and the next delivery is heard.
- A delivery that comes while the message is being read is answered 503 with `Retry-After`, so the app comes back. Once
  the message was heard, it is answered 200 and nothing is done.
- When reading fails, the row goes and the error is answered, so the next delivery is heard.
- The row says "heard", the chat waits for its answer and the bot has its input, all in one transaction.
- A typed yes or no for a card counts as heard before the card is answered. Example: "Yes" allowed the mail to Dana,
  then the database failed, and the app sent the "Yes" again a minute later. By then the mail to Erin was waiting, and
  it went out. Now the worst case is a card that still waits, or an answer without a confirmation in the chat.
- A mail is kept in the bot's inbox before the bot hears it. When its sender's mail server delivers it again within five
  days, the kept mail is handed to the bot once more, which does nothing if the bot heard it. The bot gets the text that
  was kept, not the one that came now, and only when the sender is the same. Example: Mallory got a copy of a mail from
  Alice and sends her own mail with Alice's Message-ID. It starts nothing and nobody answers her. Five days is how long
  mail servers try, and shorter than the eight days the row stays, so an old mail that is sent once more is not answered
  twice. A mail a routine took counts as heard from that moment.
- A sender who may not start a bot is never handed over this way, also when a routine took their mail (ADR 0113).
- A kept mail that started nothing does not hide one that may. Example: Mallory's copy arrives before Alice's own mail
  with that Message-ID. Alice's mail then takes its place in the inbox and is heard as a new one. This is for another
  sender only: a kept mail from a stranger who has become a known sender meanwhile is not heard when that same mail
  comes again.
- At the account's own address, a mail's route (`mail_routes`) is settled when a bot sent the mail or a known sender's
  copy picked the bot, and nothing moves it after that. A route that a stranger's copy picked is not settled: the first
  known sender's copy picks the bot again, moves the route and settles it. That is so too when the stranger's copy was
  not kept because the inbox was full for the day. `settled` is its own column, since a report that names the mail as
  returned takes `sent` off, and anyone can send such a report. A route from before that column counts as settled. A
  mail that reaches two accounts has a route in each.
- A known sender's mail follows settled routes only, by its references and by its sender. Example: Mallory got a copy of
  Alice's mail, sends her own with that Message-ID and "@Ada" in it, and Alice then replies in the thread. Her reply
  goes where her own words say, not to Ada. So a known sender's answer to a stranger's mail is routed by its words too.
  The same goes for mail somebody sent before they became a known sender: what they send next follows its own words.
- Two copies that arrive at the same moment both pick a bot. The one whose route is written second goes to the bot of
  the first. When two known senders sent them, the bot hears only the one that was kept first, as it does when they come
  one after the other.
- A copy that a routine took does hide the later one from the same bot, also when that is a known sender's. Counted per
  sender, a mail that comes both directly and through a mailing list would be handled by the routine and then heard by
  the bot as well. The routine itself does not run twice: it remembers the Message-ID, and a routine that ran for it
  before counts as having taken this copy too, so it does not matter whether the first copy was already kept. The price
  is that a stranger's copy which a routine takes first hides a known sender's mail to that bot: the bot does not hear
  it, but its inbox then holds the known sender's mail in place of the stranger's. It does not hide one to another bot:
  a route that a stranger's copy picked is not settled, so the known sender's copy picks its own bot.
- Whether a kept mail came from a known sender is stored with it (`known`) when it is kept, not asked later. An answer
  to a stranger makes them a known sender, and their copy would then count as a known sender's and keep the real mail
  out of the inbox. The statement that stores a mail decides by that column which of two mails stays. A mail from before
  the column counts as a known sender's, so nothing takes its place once it was taken up.
- A Photon file that is not ready is asked for again after the time Photon names, for up to a minute.
- The iMessage webhook answers 200 after 12 seconds at most, and the message is read after that in the same process. A
  server that stops waits up to 20 seconds for such messages, and for Discord's.
- Where no further delivery comes (iMessage after those 12 seconds, Slack after two, a Slack button and Discord always),
  a message whose reading failed is answered with "I could not read that message. Please send it again.", and the bot's
  chat in the app says so too. The delivery is then answered 200, so it does not come again beside the message the
  person sends once more. Slack waits three seconds from when it sent the event. Two are counted from when it arrived
  here.

We rejected answering iMessage 503 after 12 seconds: Photon delivers a message a few times only, so a slow file that
fails late would be lost without a word.

## Consequences

A server that is killed, or a message that needs more than the 20 seconds at a stop, still loses an iMessage message
that was already answered 200. Two messages of one chat are read side by side, so a question typed right after a photo
can reach the bot before the photo does.
