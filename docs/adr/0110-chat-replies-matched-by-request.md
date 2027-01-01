# 0110. Chat replies are matched to their request, never by time alone

- Status: accepted
- Code: `packages/core/src/channels/replies.ts` (`channelRequestId`, `cardAsked`, `replyAfterCard`, `moveToCardRun`,
  `cardsEnded`, `waitingOnCard`, `voiceNotesAnswering`), `packages/adapters/src/bots/actions.ts` (`noteCard`)

## Context

A chat app's message starts a run, and the chat waits in `channel_replies` for that run's answer. Chat apps redeliver
messages; a run can stop for a card and the owner's answer starts another run; several chats can be waiting on one bot
at once.

## Decision

- The request id is derived from the channel, chat and the app's message id, so a redelivery is the same request and
  starts no second run.
- When a run stops for a card, those it works for wait for the run the owner's answer starts. The rows of the run that
  showed the card (`channel_replies` for chats, mail and the API, `bot_requests` for other bots) carry the card's ids
  in `cards`: the approval and its action, or the card's entry. The note that brings the owner's answer names the same
  id, and only the rows with that id move to its run. The run is kept in `card_run` until the stopped run has ended,
  because the owner may answer before that; a run that answers in words settles its rows itself.
- After an allowed action went through, the bot is told only when a row carries that action's id, and only when no note
  about the action is queued already. An action that needed no card has no such row, and its outcome went back to the
  tool call. Counting anyone who waits for the bot was tried: it started a run after every write, and it could send a
  line about one person's action to another.
- A card can also end without a note: declined, out of time, answered by typing, or cleared with the chat. Its ids are
  taken off the rows then (`cardsEnded`; approvals that ran out are found when the bot goes idle). A row whose run ended
  without a word and that waits on no card is finished: the chat hears nothing, and a task sent through the API ends as
  failed. A row that does wait is `parked`, so it is not read again each time the bot goes idle.
- The notice that a card waits, and the lines a bot says between its steps, go to the chats of the run they come from,
  not to every chat the bot owes an answer. The lines of a helper or of a routine beside the chat go to none.
- One approval can be waited on by several chats, because the same action is asked only once. Each chat gets a run of
  its own: the first note moves the first chat's rows, and a second note is queued for the next chat.
- A `status` or `result` the asked bot sends itself is its answer to that request, also when an approval is still open.
  Without that the asking bot hears the same thing twice.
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

Picking voice notes by time would send one chat's note to another chat; a random request id would answer a redelivered
message twice; dropping `card_run` strands a chat when the owner answers quickly. In the owner's own chat each of two
cards gets its answer (ADR 0257). Elsewhere the first answer settles the chat, and what follows the other card is said
in the bot's own chat only. Another bot's request gets the last answer when both cards were answered before that run
ended.
