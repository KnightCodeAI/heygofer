# 0262. The server raises a chat's unread mark, and any screen that shows the chat clears it for all

- Status: accepted
- Code: `raiseUnread` in `packages/core/src/account/state.ts`, `notifyOwner` in `packages/adapters/src/bots/inbox.ts`,
  `packages/adapters/src/bots/groups.ts`, `packages/ui/src/shell/read-marks.ts`

## Context

A bot in the list had an unread number, but only the owner's own "Mark unread" ever set it. An owner with twenty bots
who looked away could not see which of them had answered.

## Decision

- The mark goes up where the owner would be notified: at a finished answer, a card that waits, and the report of a
  routine. It does not depend on the notification settings. Steps before the answer, and a routine run that found
  nothing new, do not raise it. In a group, each member's answer does.
- The number is stored in the account's sidebar state, so it is the same on every device and outlives a restart.
- The browser clears it, because only the browser knows that a chat is on a screen: the chat is open, the tab is
  visible, and on a phone no pane covers it. The server sends the change to every other screen.
- The screen that shows the chat never draws that chat's mark, so no mark flashes up at each answer.
- The messages of a chat get their bots without the mark (`chatBots` in `packages/ui/src/client/chat-bots.ts`), so a
  mark that goes up or down draws no message of a long chat again.
- A clear that fails, or was not heard back because the connection was not up yet, is made good: the browser asks
  again after ten seconds, and reads the list again when its own copy still shows a mark.
- "Mark unread" on the open chat stays until the owner leaves that chat and comes back to it.

## Consequences

- A chat left open on a visible screen counts as seen, also when nobody sits there.
- An answer read in a chat app stays marked in HeyGofer: the chat apps do not tell when a message was read.
- Answers from before this change have no mark.
