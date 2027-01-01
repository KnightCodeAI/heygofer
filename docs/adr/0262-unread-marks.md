# 0262. The server raises a chat's unread mark, and any screen that shows the chat clears it for all

- Status: accepted
- Code: `raiseUnread` in `packages/core/src/account/state.ts`, `notifyOwner` in `packages/adapters/src/bots/inbox.ts`,
  `packages/adapters/src/bots/groups.ts`, `packages/ui/src/shell/read-marks.ts`

## Context

A bot in the list had an unread number, but only the owner's own "Mark unread" ever set it. An owner with twenty bots
who looked away could not see which of them had answered.

## Decision

- The mark goes up at a finished answer, a card that waits, and the report of a routine. It does not depend on the
  notification settings. Steps before the answer, and a routine run that found nothing new, do not raise it. In a
  group, each member's answer does.
- An answer raises it as soon as it is shown. The notification waits for the check of the answer, which asks a model
  and takes seconds. A mark that waited as well would come after the owner had read the answer and gone, or on a chat
  they had cleared meanwhile. A routine's report still waits for the verdict of its run. An answer that the check sends
  back to work is in the chat too, so it counts, and so does the next one.
- The number is stored in the account's sidebar state, so it is the same on every device and outlives a restart.
- The browser clears it, because only the browser knows that a chat is on a screen: its messages have loaded, the tab
  is visible, no dialog with an address of its own (Settings, New bot, Memory, the routine editor, Clear chat),
  routine or bot-to-bot page covers it, and on a phone no pane does. The chat has to stay there for a second, so
  stepping through the list with the keyboard clears nothing. The server sends the change to every other screen.
- The browser says how many marks its screen had, and the server takes off only so many. Setting the number to 0 would
  also take the mark of an answer that came while a slow phone's request was on its way. A browser that sends no number
  clears all, as before.
- While the list is being read, its answer can be older than an event about a mark. The browser then applies the event
  and reads the list again.
- The screen that shows the chat never draws that chat's mark, so no mark flashes up at each answer.
- The messages of a chat get their bots without the mark (`chatBots` in `packages/ui/src/client/chat-bots.ts`), so a
  mark that goes up or down draws no message of a long chat again.
- A clear that fails or is not heard back is made good: after ten seconds the browser asks again and reads the list
  again.
- "Mark unread" on the open chat stays until the owner leaves that chat and comes back to it. A dialog over the chat
  is not leaving it. Writing in the chat ends it too: an owner who writes there has read it, and the number would go
  up at each answer they see. The tab keeps this in its memory only.

## Consequences

- A chat left open on a visible screen counts as seen, also when nobody sits there.
- A chat marked unread by hand loses the mark when the tab is loaded again on that chat, or when another device shows
  it. Keeping it would need a second kind of mark on the server.
- Two screens that show the same chat each take off what they had seen. If both leave it at the moment a new answer
  comes, the slower one can take that answer's mark.
- An answer below the part of the chat that is on the screen counts as seen: the browser looks at the open chat, not at
  how far it is scrolled.
- A card answered on the Inbox page keeps its number until the chat is opened.
- An answer read in a chat app stays marked in HeyGofer: the chat apps do not tell when a message was read.
- Answers from before this change have no mark.
