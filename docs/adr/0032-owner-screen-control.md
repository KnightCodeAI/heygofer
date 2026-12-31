# 0032. One actor on a bot's screen at a time, handed back after a minute unseen

- Status: accepted
- Code: `packages/adapters/src/bots/computers.ts` (`CONTROL_CHECK_IN_MS`, `CONTROL_IDLE_MS`, `screenBusy`),
  `packages/adapters/src/computers/screen-actions.ts` (`computerBrowser`, `computerDesktop`),
  `packages/adapters/src/bots/computer-screens.ts` (`attachScreen`: `seen`,
  `checkIn`, controllers read at open)

## Context

The owner can take control of a bot's screen (to sign in, to fetch a two-factor code). The bot and the owner acting
at once corrupt each other's work, and the owner may close the tab without handing control back.

## Decision

- While the owner holds control, the bot's actions that change the screen are refused; reads (browser snapshot,
  location, screenshot) still run.
- An open screen in view checks in every `CONTROL_CHECK_IN_MS` (20 s). Once nobody has for `CONTROL_IDLE_MS` (60 s),
  control goes back to the bot at its next action, and that one action is refused so the bot looks at the screen the
  owner may have changed before acting.
- Out of view, a viewer's hold is released at once, but the owner in control keeps theirs until it lapses unrenewed:
  long enough to fetch a code from another tab, not long enough for a forgotten tab to keep a paid computer awake.
- A screen reads who holds control when it opens, so input sent the moment it opens is not dropped as a viewer's.

## Consequences

No interleaved input; a forgotten takeover returns within a minute. Removing the refused-once step lets the bot act on
a stale picture of the page; releasing the controller's hold on hide breaks the "fetch a code from another tab" flow.
