# 0111. The chat router never acts on a guess

- Status: accepted
- Code: `packages/core/src/channels/router.ts` (`pickBot`, `routerAnswer`, `ROUTER_MIN_CONFIDENCE`, `FOLLOW_UP_MS`)

## Context

A chat app or the account's mail address is linked once per account, so each incoming message must be given to one of
the account's bots. A model reads the message against what each bot is for; it can fail, time out, answer badly or be
unsure.

## Decision

- Order: a tap on a card's button goes to the card's bot; a pinned chat goes to its bot; a message
  naming a bot ("@Ada", "Ada, ...") goes to it, even a paused one (it answers that it is paused); otherwise the router
  model decides.
- The router is asked even during a follow-up: found live, "plan my week" sent right after a code question stayed with
  the code reviewer when follow-ups skipped the router.
- An answer that does not parse, names no bot of the account, has confidence below 0.6, fails or takes over 8 s is not
  acted on: it stays with the bot of a conversation from the last two minutes, else goes to the main bot, and the log
  says why.
- `ask: false` skips the router and lands on the main bot: mail from a stranger must not spend the owner's money.
- A message someone else sent (a mail, another person in a room) is given to the router as fenced data, and the prompt
  says so: the writer must not talk the router into a bot, and so into its apps. Naming a bot with "@" still works for
  them, as above. The owner's own message is given as the owner's, since they may say who it is for.
- The model call is injected (`RouteJudge`) so tests drive the decision without a network.

## Consequences

Misroutes fall back to a predictable bot. Acting on low-confidence or off-roster answers sends messages to the wrong
bot; routing stranger mail through the model lets anyone spend the owner's credit.
