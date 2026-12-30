# 0162. Preparation reserves a request's worst-case cost under the account lock before it runs

- Status: accepted
- Code: `packages/core/src/nudges/allowance.ts` (`maxRequestCost`, `reserveSpend`, `settleSpend`),
  `packages/adapters/src/bots/nudges.ts` (`holdSpend`, `settleHeld`)

## Context

Automatic preparation spends from a monthly allowance, and several bots may make model requests at once.

## Decision

Before each request its maximum cost (every input character as a token at the dearest input rate, cache writes
included, plus the whole output budget at the dearest output rate) is reserved under the account's spend row lock; the
real cost replaces the reservation when the request ends. A request that does not fit, or arrives while preparation is
paused, does not run. The estimate is deliberately high: the allowance must hold.

What is reserved is also written down for the bot, in the same transaction. A request can end without an answer: the
owner stops the bot, or the server restarts. Example: a request of 40,000 characters to a model of $5 and $25 a million
tokens reserves $1.00. Kept only in memory, that dollar of the $5 allowance stayed used until the end of the month. When
a check ends, and before the next one starts, whatever is still written down is settled at the price of its input, at
four characters a token. A provider bills the input of a request that was cut off, and what it wrote is not known.

## Consequences

Parallel requests cannot spend the same remainder. Reserving the expected rather than the maximum cost lets the
allowance overrun.
