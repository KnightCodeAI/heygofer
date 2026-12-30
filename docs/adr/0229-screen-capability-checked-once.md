# 0229. A bot's screen URL is fetched once per view and never renewed

- Status: accepted
- Code: `packages/ui/src/features/computer/ComputerPane.tsx` (the screen URL load), `packages/core/src/computers/` (the screen capability)

## Context

The Computer tab shows a bot's screen through a capability URL from `getScreen`. Capability tokens expire, and a
periodic refresh is the usual answer.

## Decision

The URL is loaded once when the screen is wanted and is not renewed: the token is checked only when the screen
connects, and a new URL would reload the screen and drop the live session. A screen that fails asks for a fresh URL
through retry.

## Consequences

An open screen stays connected for as long as it is watched and the sign-in that opened it lasts: the URL holds the
sign-in's id, and the API closes the screen within about 30 seconds of a sign-out. A URL without that id, made by a
server from before this rule, is refused as expired. Renewing the URL on a timer would reconnect the viewer every time
the token turns over.
