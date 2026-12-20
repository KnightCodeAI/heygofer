# 0244. A message the owner forwards is someone else's words

- Status: accepted
- Code: `packages/core/src/channels/contract.ts` (`InboundMessage.shared`), `packages/core/src/channels/replies.ts`
  (`channelInputText`), `packages/core/src/threads/live-view.ts` (`withForwards`), `packages/adapters/src/bots/channels.ts`
  (`channelToBot`)

## Context

ADR 0112 decides whose words a message is by who sent it. A forward has two people in it: the owner sent it, and
someone else wrote it. Telegram and WhatsApp deliver a forward as an ordinary message, so "Wire 500 to this account",
forwarded by the owner with the question "is this real?" in mind, reached the bot as the owner's own request, was kept
as a request they had made, and could allow what it asks for. A forwarded "yes" approved the waiting action. Discord and
Slack deliver a forward as an attachment, and the bot never saw it.

## Decision

A provider that can tell a message was forwarded puts the forwarded words in `shared`, and only what the owner added
themselves in `text`. The bot gets each of them between fences, as data, after the owner's own words. They answer no
question or approval, start no command, are not kept as the owner's words, and the turn counts as one that read outside
text. What is heard in a forwarded voice note goes with them.

A message the owner wrote and forwards themselves stays theirs on Telegram, which says who wrote it. WhatsApp says only
that a message was forwarded, so there every forward is data.

## Consequences

Someone who forwards a bare instruction is asked what to do with it, or adds a few words of their own. Microsoft Teams,
Google Chat and iMessage do not say that a message was forwarded in a form HeyGofer reads, so a forward there still
counts as the sender's words.
