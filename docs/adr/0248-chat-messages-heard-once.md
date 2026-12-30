# 0248. A chat message is heard once, and a delivery that comes meanwhile is asked to come again

- Status: accepted
- Code: `packages/core/src/channels/heard.ts` (`hearOnce`), `packages/adapters/src/bots/channels.ts` (`channelToBot`),
  `packages/core/src/channels/inbound.ts` (`receiveMail`), `apps/api/src/app.ts` (`heardOrBusy`, `/hooks/imessage`),
  `apps/api/src/server.ts` (`stop`),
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
- A mail is kept in the bot's inbox before the bot hears it. When its sender's mail server delivers it again within five
  days, the kept mail is handed to the bot once more, which does nothing if the bot heard it. The bot gets the text that
  was kept, not the one that came now, and only when the sender is the same. Example: Mallory got a copy of a mail from
  Alice and sends her own mail with Alice's Message-ID. It starts nothing and nobody answers her. Five days is how long
  mail servers try, and shorter than the eight days the row stays, so an old mail that is sent once more is not answered
  twice. A mail a routine took counts as heard from that moment.
- A sender who may not start a bot is never handed over this way, also when a routine took their mail (ADR 0113).
- A kept mail that started nothing does not hide one that may. Example: Mallory's copy arrives before Alice's own mail
  with that Message-ID. Alice's mail then takes its place in the inbox and is heard as a new one. At the account's own
  address the bot is picked again for it, since Mallory's words picked the first one. That is so too when the inbox was
  full for the day and Mallory's copy was not kept. This is for another sender only: a mail from a stranger who has
  become a known sender meanwhile is not heard when that same mail comes again.
- A copy that a routine took does hide the later one, also from a known sender. A routine runs once for a Message-ID,
  whoever sent it. Counted per sender, a mail that comes both directly and through a mailing list would run it twice.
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
