# 0242. A routine's run is named by its sender's id, or by its time, and an unnamed event is always new

- Status: accepted
- Code: `packages/core/src/routines/fire.ts` (`routineInput`), `packages/core/src/routines/store.ts` (`ranDelivery`,
  `lockDelivery`), `packages/core/src/routines/github.ts` (`githubDelivery`), `packages/adapters/src/bots/routines.ts`
  (`fireDue`), `packages/adapters/src/runs/alarm.ts` (`armBotAlarm`)

## Context

Every run is stored under a name, and the name is unique, so that a crash or a sender's second try admits nothing new.
0174 named an event without an id by its text, and the second event with the same text then never ran: a webhook that
always posts `{}`, or the same words in Slack a day later.

## Decision

- A scheduled firing is named by its deadline (`at-…`), and a run after another routine by the run it follows. A run
  after another once took its own next deadline as its name, and every later alarm failed on it; the `at-` keeps a
  scheduled run clear of the rows that still hold such a name.
- A retry adds how many failures came before it, and its own time: the count starts again whenever another run of the
  routine ends well or is stopped, so the count alone can repeat. A retry runs once because the pass that starts it
  takes the stored retry in the same transaction.
- An event is named by the id its sender gives it: a Slack post's channel and time, a Slack reaction's `event_id`, an
  app event's `webhook-id`, an email's `Message-ID`, a webhook's delivery header. The same id again admits nothing.
  Slack sends a post that mentions the app as two events with two ids, so `event_id` would run a routine twice.
- A GitHub event is named by a digest of its signed body. GitHub's delivery id is a header it does not sign, so whoever
  holds one signed body could send it again under a new id. A redelivery has the same body. The digest is kept per
  routine, so a captured body can still run once on a routine that never stored it, and two events whose bodies match
  byte for byte are one run. A mail's `Message-ID` and a webhook's delivery header are not signed by anyone.
- An event without an id is new each time, and so is a Test run.
- The check that a delivery has run locks that delivery, not the routine. A busy bot's event, Test and retry runs, and
  its runs after another routine, write rows they share before they reach the routine, so a lock on the routine first
  makes two of them wait on each other. The alarm's scheduled pass still locks its due routines first, so an event for a
  routine that is due at that moment can cross it; one of the two then fails and is tried again or told to the owner.

## Consequences

A run and its record are stored in one transaction, so a crash leaves both or neither and needs no digest to tell. A
sender that gives no id and sends again runs the routine twice, also after a time-out that hid a stored run; so does a
mail without a `Message-ID` whose keeping failed after its routines ran.

A name that repeats fails the whole pass of the bot's alarm. So its other routines wait, and so do the check for a run
that is stuck, the wake that ends a sleep or a wait for the model, and the next alarm. A bot that crashed does not wait:
the recovery scan wakes it. The alarm's job is tried again for as long as it fails, up to six hours apart, and does not
give up: it may fail 32,767 times, the most the queue can store. The alarm of a closed account ends at once (0249).
