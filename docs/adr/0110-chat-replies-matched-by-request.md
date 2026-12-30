# 0110. Chat replies are matched to their request, never by time alone

- Status: accepted
- Code: `packages/core/src/channels/replies.ts` (`channelRequestId`, `replyAfterCard`, `waitAfterCard`,
  `voiceNotesAnswering`, `someoneWaiting`)

## Context

A chat app's message starts a run, and the chat waits in `channel_replies` for that run's answer. Chat apps redeliver
messages; a run can stop for a card and the owner's answer starts another run; several chats can be waiting on one bot
at once.

## Decision

- The request id is derived from the channel, chat and the app's message id, so a redelivery is the same request and
  starts no second run.
- When a run stops for a card, its chats wait for the run the owner's answer starts. That submission is remembered,
  because the owner may answer before the stopped run has ended, and that run's chat then joins it.
- After an allowed action went through, the bot is told only when someone still waits for its word: a chat or a public
  API request whose run has not answered yet, also when that run is still going, or a bot whose request it is. Without
  that, a run that is still going ends silently later, and nobody starts the run it waits for. The cost is one more line
  in the bot's own chat when the run would have answered in words anyway.
- Marking a chat as waiting and starting the run after the card take the same lock. Otherwise each can miss the other's
  write, and the chat waits forever.
- Voice notes a bot posted are sent to a chat only when the note is tied to that chat's request (`entry.answers`), not
  because they were posted after it arrived.

- A reply is marked done before it is sent, so a crash cannot send it twice. When the app answers 429 and nothing of
  the reply was posted, a `chat-reply` job sends it again after the wait the app asks for (ten minutes at most, five
  sends in all). Failing to read what the answer needs, before anything is sent, is put off the same way, half a minute
  at a time. The job has one attempt: the queue's own retry after a crash could post the answer again. Any other
  failure may have posted it, so it is final: the bot's chat gets a line saying the answer, or the rest of it, did not
  get through, and why. Waiting inside the sender was tried and dropped: webhooks, the bot's next answers and a
  shutdown all wait on a send. Progress lines and notices are never sent again; late, they mislead.

## Consequences

Picking voice notes by time would send one chat's note to another chat; a random request id would answer a
redelivered message twice; dropping the remembered submission strands a chat when the owner answers quickly.
