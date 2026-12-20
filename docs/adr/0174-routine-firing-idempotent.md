# 0174. A routine firing's request id makes firing the same deadline or event twice one input

- Status: accepted
- Code: `packages/core/src/routines/fire.ts` (`routineInput`)

## Context

A crash between firing and recording can fire the same schedule or event again; senders retry deliveries.

## Decision

A scheduled firing is named by its deadline and an event by the id its sender gives it: Slack's `event_id`, GitHub's
`X-GitHub-Delivery`, a webhook's delivery header, an app event's `webhook-id`, an email's `Message-ID`. The same id
again admits nothing, and the check locks the routine, so two copies at once are one run. A Test run is named by when
it was asked for, so it never collides with the scheduled firing.

An event without an id is new each time. It was named by a digest of its text before, and the second event with the
same text never ran: a webhook that always posts `{}`, or the same words in Slack a day later. A run and its record
are stored in one transaction, so a crash leaves both or neither and needs no digest to tell.

## Consequences

Re-firing after a crash admits nothing new. A sender that gives no id and sends again after it was answered runs the
routine twice.
