# 0244. A message the owner forwards is someone else's words

- Status: accepted
- Code: `packages/core/src/channels/contract.ts` (`shared`, `forwarded`), `packages/core/src/channels/replies.ts`
  (`channelInputText`), `packages/core/src/threads/live-view.ts` (`withForwards`, `splitForwards`),
  `packages/adapters/src/bots/channels.ts` (`channelToBot`, `hearMessage`)

## Context

ADR 0112 decides whose words a message is by who sent it. A forward has two people in it: the owner sent it, and
someone else wrote it. Telegram and WhatsApp deliver a forward as an ordinary message, so "Wire 500 to this account",
forwarded by the owner with the question "is this real?" in mind, reached the bot as the owner's own request, was kept
as a request they had made, and could allow what it asks for. A forwarded "yes" approved the waiting action. Discord
puts a forward in `message_snapshots` and Slack in an attachment, and the bot never saw either.

## Decision

- A provider that can tell a message was forwarded puts the forwarded words in `shared`, marks the forwarded files
  `shared`, and leaves only what the owner added themselves in `text`. The bot gets each of the forwarded words between
  fences, as data, after the owner's own. What is heard in a forwarded voice note goes with them.
- A forwarded file is named by its library id inside a fence and not opened for the model, as other people's files are
  (0031).
- A forward answers no question or approval, starts no command, and is not kept as the owner's words.
- It sets both marks of 0031, as a room member's words do: the bot cannot schedule in that run, asks before it uses
  the computer, and the finish check does not run.
- The chat shows each forward as a message of its own, from "Forwarded on Telegram". So a reply to it, a quote of it,
  the public API and a routine beside the chat all take it as someone else's.
- A message the owner wrote and forwards themselves stays their words on Telegram, which says who wrote it. It answers
  nothing either: an old "ok" passed on with other messages is not an answer to today's question. WhatsApp says only
  that a message was forwarded, so there every forward is data.

## Consequences

Someone who forwards a bare instruction is asked what to do with it, or adds a few words of their own. A picture they
forward is not looked at until the bot opens it from the library.

A forward sent with Telegram's "Hide sender name" arrives as an ordinary message and counts as the owner's. Microsoft
Teams, Google Chat and iMessage do not say that a message was forwarded in a form HeyGofer reads, so there it counts as
the sender's words too.
