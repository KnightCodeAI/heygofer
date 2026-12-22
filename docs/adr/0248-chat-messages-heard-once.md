# 0248. A chat message is heard once, and iMessage's webhook is answered before its files are ready

- Status: accepted
- Code: `packages/adapters/src/bots/channels.ts` (`channelToBot`), `packages/core/src/channels/replies.ts`
  (`recordChannelReply`), `apps/api/src/app.ts` (`/hooks/imessage`),
  `packages/adapters/src/providers/messaging/imessage/photon.ts` (`read`)

## Context

A chat app that gets no answer to a webhook in time sends the message again. The files of a message are fetched, and
voice notes transcribed, before the answer goes out. Example: a voice note takes 25 seconds, Photon stops waiting after
20 and sends it again, and the bot's library gets the file twice and the transcription is paid twice.

Photon also answers 409 or the like with `Retry-After` while a photo is still uploading. A photo read too early was kept
without its type, or not at all.

## Decision

- The row in `channel_replies` that waits for the bot's answer is written before any file is fetched. A message whose
  row is already there is not heard again. When hearing it fails, the row is removed, so the next delivery is heard.
- A Photon file that is not ready is asked for again after the time Photon names, for up to a minute.
- The iMessage webhook answers after 12 seconds at most, and the message is heard after that in the same process.

## Consequences

The row goes once the bot has answered, so a delivery that comes again after that is heard as a new message. A server
that stops after the 12 seconds, while a file is still being fetched, loses that message. The other chat apps still
answer their webhook only when the message was heard.
