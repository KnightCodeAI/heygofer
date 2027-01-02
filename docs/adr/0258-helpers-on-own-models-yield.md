# 0258. A helper on the owner's own model gives way to a bot's turn

- Status: accepted
- Code: `packages/adapters/src/desktop/relay.ts` (`hold`), `packages/adapters/src/bots/counted-models.ts`
  (`countedModels`), `packages/adapters/src/bots/actions.ts` (`gateContext`),
  `packages/core/src/memory/recall.ts` (`unlessAway`, `modelHelper`)

## Context

A bot can run on a model of the owner's own computer, reached through the desktop app. Its turns did; the work around
them did not, because it looked only at the models of the server. Such a bot took no notes after a run, had no finish
check and no skill review, and could not answer in a group chat.

A model at home is often slow and answers one request at a time. Notes from a long run can take minutes, and the
owner's next message would wait behind them. The computer can also be off.

## Decision

- `countedModels` gives a bot the models of the owner's computer too, through the same relay as its turns.
- Work nobody waits for is marked `background`: notes, the finish check, the skill review, the writing style and the
  first look of a preparation check. Work somebody waits for is not: a turn, an answer in a group, the
  choice of who answers, preparing a skill.
- The checks that can let something through without the owner's yes do not use such a model: the review of an action
  in Auto mode, the owner's written rules, a site, the computer's screen, and a note from outside text. They look only
  at the models of the server, so such a bot asks or is refused, as before. A reviewer from a provider that the owner
  chose in the settings still works.
- Preparing a skill takes personal details out of it. When the bot's model is gone, the skill is not saved. It is never
  saved without that check.
- The writing style is learned from the owner's sent mails. While an active bot runs on the owner's computer, only the
  models there read them, and never a provider's, also when the computer is off. Archived bots never count.
- The process that holds the link to the computer sees every request of the account, so it decides. A request that is
  not in the background stops the background ones to the same model server. While one runs, a background request is
  refused at once. No queue is kept.
- A stopped request closes its connection on the computer, so the model stops working on it. This holds for a turn the
  owner stops too.
- A background request ends after ten minutes. A finish check ends after 30 seconds, on every model, because the "done"
  notice, the answer to another bot and the next turn's chat answers wait for it.
- The notes and the skill review hold up nothing: not the end of a turn, and not a bot that opens. An owner's message
  that waited for the bot to open could otherwise never start the turn that stops them.
- A helper that got no answer from such a model is skipped with one line in the log. Notes stay due, and so do the
  steps of a skill review: each is tried once after the next run. Nothing is tried again on a timer.
- Notes for a message are picked by the search alone, since the owner waits for that message.
- A bot on such a model sends no quick updates. They are wanted only while its turn runs, and the model is busy with
  that turn. Its prompt does not promise them either. One chosen for quick updates from a provider still works.
- A helper's request that does not fit such a model is cut in the middle. Tidying the notes and preparing a skill are
  not asked at all then, because their answer replaces the text and would lose what was cut. A request to a provider
  goes out whole: we count three bytes for a token, so we would cut some that fit.
- A preparation check with such a model does not look at the monthly allowance, which is money, and does not start
  while the computer is offline.

## Consequences

An owner who writes without a pause gets notes only once they pause. A finish check that was skipped is not done
later: it is about a run that is over.

A preparation check that is past its first look counts as a turn. On a slow computer the owner's message can wait for
the request it is on.

Letting the model server queue the requests was the alternative. Ollama serves them in order, so the owner would wait
for the notes.
