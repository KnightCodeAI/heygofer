# 0242. A routine's run is named by what its sender signed, or by its time, and an unnamed event is always new

- Status: accepted
- Code: `packages/core/src/routines/fire.ts` (`routineInput`), `packages/core/src/routines/store.ts` (`ranDelivery`,
  `lockDelivery`), `packages/core/src/routines/github.ts` (`githubDelivery`)

## Context

Every run is stored under a name, and the name is unique, so that a crash or a sender's second try admits nothing new.
0174 named an event without an id by its text, and the second event with the same text then never ran: a webhook that
always posts `{}`, or the same words in Slack a day later.

## Decision

- A scheduled firing is named by its deadline. A Test run and a run after another routine are named by when they fired:
  named by the deadline, the run after another took the next scheduled run's name, and every later alarm failed on it.
- An event is named by the id its sender gives it: Slack's `event_id`, an app event's `webhook-id`, an email's
  `Message-ID`, a webhook's delivery header. The same id again admits nothing.
- A GitHub event is named by a digest of its signed body. GitHub's delivery id is a header it does not sign, so whoever
  holds one signed body could send it again under a new id. A redelivery has the same body.
- An event without an id is new each time.
- The check that a delivery has run locks that delivery, not the routine. A busy bot's runs write rows they share before
  they reach the routine, so a lock on the routine first makes two of them wait on each other.

## Consequences

A run and its record are stored in one transaction, so a crash leaves both or neither and needs no digest to tell. A
sender that gives no id and sends again after it was answered runs the routine twice; so does a mail without a
`Message-ID` whose keeping failed after its routines ran.
