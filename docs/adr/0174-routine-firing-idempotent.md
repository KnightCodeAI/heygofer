# 0174. A routine firing's request id makes firing the same deadline or event twice one input

- Status: superseded by 0242
- Code: `packages/core/src/routines/fire.ts` (`routineInput`)

## Context

A crash between firing and recording can fire the same schedule or event again; senders retry deliveries.

## Decision

A scheduled firing is named by its deadline and an event by its digest, or by the delivery id its sender names (a
retry admits nothing, two deliveries with the same body are two runs). A Test run is named by when it was asked for,
so it never collides with the scheduled firing.

## Consequences

Re-firing after a crash admits nothing new. Random request ids would double-run routines.
