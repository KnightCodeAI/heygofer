# Chat

A user writes to a bot in its conversation and the bot's reply streams in below, with a Stop button while it streams.

## Sub-features

- `chat-send` sends the composer's text as the user's message.
- `chat-stream` shows the reply as it streams, and Stop while it does.
- `chat-done` leaves the finished reply with its message actions.
- `chat-sender` names who wrote a message that came in by mail or from someone else in a chat app.
- `chat-older` brings earlier messages in above the chat with "Show earlier messages", or opens the chat at an old
  message chosen in Search.

## How to get to it (user POV)

- Choose a bot in the sidebar's bot list.
- Open its address, such as `bots/reviewer`.

## Driving it with drive.ts

Preconditions:

- Baseline from `README.md`.

- **Open.** `node .agents/skills/verify-heygofer/scripts/drive.ts goto bots/reviewer`. The composer `textbox "Message"` has the placeholder "Message Reviewer".
- **Send.** `node .agents/skills/verify-heygofer/scripts/drive.ts fill --role textbox --name Message --value "Review PR 12"`, then
  `node .agents/skills/verify-heygofer/scripts/drive.ts press Enter`. An `article` with "You" and "Review PR 12" appears.
- **Streaming.** `node .agents/skills/verify-heygofer/scripts/drive.ts wait --role button --name Stop --exact`, then
  `node .agents/skills/verify-heygofer/scripts/drive.ts screenshot .verify/evidence/chat/streaming.png`.
- **Done.** `node .agents/skills/verify-heygofer/scripts/drive.ts wait --role button --name Stop --exact --gone --timeout 30000`. An `article` from
  "Reviewer" starts "On it. I'll pull the branch".
- **Sender.** `node .agents/skills/verify-heygofer/scripts/drive.ts goto bots/inbox`. The first `article` reads "Email from
  dana@example.com", on the bot's side, and not "You".
- **Proof.** `node .agents/skills/verify-heygofer/scripts/drive.ts snapshot --within main --out .verify/evidence/chat/replied.aria.txt` and
  `node .agents/skills/verify-heygofer/scripts/drive.ts screenshot .verify/evidence/chat/replied.png`.

## Gotchas

- The baseline's chats are short, so none shows "Show earlier messages". It appears in a chat of over 100 messages
  once the bot has been idle and is written to again.
- The fake's reply is fixed per bot; check that it arrived, not its wording, unless the change is to the wording.
