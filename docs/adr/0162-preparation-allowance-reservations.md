# 0162. Preparation reserves a request's worst-case cost under the account lock before it runs

- Status: accepted
- Code: `packages/core/src/nudges/allowance.ts` (`maxRequestCost`, `inputCost`, `lockSpend`, `reserveSpend`,
  `settleSpend`), `packages/adapters/src/account/held-allowance.ts` (`holdSpend`, `settleHold`, `settleLeft`,
  `limitOutput`), `packages/core/src/nudges/engine-due.ts` (`waitsAfterFailure`),
  `packages/adapters/src/bots/nudges.ts` (`holdsGone`, `stopRefused`)

## Context

Automatic preparation spends from a monthly allowance, and several bots may make model requests at once. One bot may
too: after a restart the engine sends the request that was cut off again, while the next check already runs.

## Decision

Before each request its maximum cost (every input character as a token at the dearest input rate, cache writes
included, plus the whole output budget at the dearest output rate) is reserved under the account's spend row lock; the
real cost replaces the reservation when the request ends. The estimate is deliberately high: the allowance must hold.

The output budget of a check's request is at most 16,000 tokens, plus the thinking budget where the provider takes one.
Some models may write 128,000 tokens, which alone costs more than the usual $5 allowance, so no request to them would
ever fit.

A request that does not fit, or arrives while preparation is paused, does not run, and its check fails. The engine sends
a request whose hook throws, so the hook stops the check's conversation first; the engine sends nothing for a stopped
one. A request whose cost could not be written down is stopped the same way.

Checks within an hour share a conversation, which grows with each one. Counted at one token a character, it stops
fitting the allowance long before the engine shortens it. So after a refused request the next check starts a new
conversation. Example: a model of $10 and $40 a million tokens and $5 left refuses from about 436,000 characters on,
which one busy hour can reach.

A failed check leaves its open matters due, so the next one would start about six minutes later and fail again, day
and night. Instead the bot waits 5 minutes after the first failure and twice as long after each further one, up to 4
hours (`failedWait`). A source that changed or sent an event starts a check anyway, which takes the due matters along.
A check that succeeds ends the wait, and so does the owner changing anything in Settings, Preparation, such as the
allowance, or a bot writing the owner's watch rule there. Choosing another model or repairing a key does not. A server
that restarts during a check fails it too, so its matters wait 5 minutes.

What is reserved is also written down for the bot, in the same transaction, in one row for each request that holds it:
the engine's task, or the call that screens the sources. A request can end without an answer: the owner stops the bot,
or the server restarts. Example: a request of 40,000 characters to a model of $5 and $25 a million tokens reserves
$1.00. Kept only in memory, that dollar of the $5 allowance stayed used until the end of the month.

- An answer settles only its own row. If its row is gone, its cost is added.
- When a check starts or ends, and when the bot is opened, the rows whose request is gone are settled: the task has
  ended, or the screening call is not in this process. The row of a request that still runs, or that the engine will
  send again, stays.
- When the same task holds again, its earlier attempt is settled first. A body built twice in one attempt was refused by
  the provider and costs nothing.
- Every hold and every settling takes the account's spend rows first, so two of them cannot wait for each other.

A request that was cut off (stopped, lost in a restart, or left because the model stayed silent) counts at the price of
its input: the input rate for its size, at four characters a token, and one token for each character outside ASCII. A
provider bills that input, and what the model wrote is not known. Cache rates are left out, so a cached prefix counts
too high and a cache write a little too low. A request that ended in another error counts at the cost it reported.

## Consequences

Parallel requests cannot spend the same remainder. Reserving the expected rather than the maximum cost lets the
allowance overrun. The summary the engine writes when a check's conversation grows long is not held and not counted.
