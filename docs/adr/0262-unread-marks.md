# 0262. The server raises a chat's unread mark, and any screen that shows the chat clears it for all

- Status: accepted
- Code: `raiseUnread` in `packages/core/src/account/state.ts`, `notifyOwner` in `packages/adapters/src/bots/inbox.ts`,
  `routineOutcome` in `packages/adapters/src/bots/routines.ts`, `packages/adapters/src/bots/groups.ts`,
  `packages/ui/src/shell/read-marks.ts`, `current` in `packages/ui/src/client/socket.ts`

## Context

A bot in the list had an unread number, but only the owner's own "Mark unread" ever set it. An owner with twenty bots
who looked away could not see which of them had answered.

## Decision

- The mark goes up at a finished answer, a card that waits, and the report of a routine. It does not depend on the
  notification settings. Steps before the answer, and a routine run that found nothing new, do not raise it. In a
  group, each member's answer does.
- The other lines that the server writes to the owner raise it too, as they go through `notifyOwner`: a run that was
  stopped for making no progress (`stuck.ts`), the owner's computer that needs them (`computers.ts`), an offer of
  prepared work (`nudges.ts`), and a routine that is paused or could not check everything (`routines.ts`). A run that
  was stopped counts once at most: the words it had begun with are not an answer.
- An answer raises it as soon as it is shown. The notification waits for the check of the answer, which asks a model
  and takes seconds. A mark that waited as well would come after the owner had read the answer and gone, or on a chat
  they had cleared meanwhile. A routine's report still waits for the verdict of its run. An answer that the check sends
  back to work is in the chat too, so it counts, and so does the next one.
- Only the words of the chat itself are its answer. A routine that runs beside the chat is another conversation of the
  same bot, and its report raises its own mark and sends its own notification when that run is settled. The chat's
  answer is marked when the chat's run ends, also while a routine beside it goes on.
- An owner can write while a routine runs in the chat. Most often the words join the run, and its last message counts
  once, as the answer to the owner, which quiet hours for routines do not hold back. That is so too when the bot had
  answered the owner in an earlier message of the run: it cannot be told from a step such as "Let me check". Words that
  get a run of their own get an answer of their own, and the report and the answer each raise the mark and send a
  notification, also when they say the same. A routine that found nothing used to take the owner's answer down with it.
- A routine is settled a little after it ends, and the owner may write in between. That answer belongs to the next
  turn, which marks it and tells of it. So the search for the owner's words stops at the last response of the turn that
  ended.
- A turn that waits to ask a busy model again has not ended. Nothing is marked or sent until it has.
- The number is stored in the account's sidebar state, so it is the same on every device and outlives a restart.
- The browser clears it, because only the browser knows that a chat is on a screen: its messages are the newest, the tab
  is visible, no dialog with an address of its own (Settings, New bot, Memory, the routine editor, Clear chat),
  routine or bot-to-bot page covers it, and on a phone neither a pane nor the bot list does. The chat has to stay there
  for a second, so stepping through the list with the keyboard clears nothing. The server sends the change to every
  other screen.
- Messages are the newest once the server has answered for that chat on the connection in use. The bot list is read over
  HTTP, so it can show a mark for an answer that a cut connection has not brought yet. After a cut, and when a tab was
  hidden for five seconds or more, the browser asks for what it missed. The server answers a chat that missed nothing
  with an empty change, which older browsers pass over.
- The browser says how many marks its screen had, and the server takes off only so many. Setting the number to 0 would
  also take the mark of an answer that came while a slow phone's request was on its way. A browser that sends no number
  clears all, as before.
- Each change of the number also raises a counter next to it, in the same locked row. Events are written after the
  change, so two can arrive in the wrong order. The browser keeps the number with the higher counter and takes the rest
  of the event. The answer to a slow save, such as a rename, holds a whole bot and follows the same rule, and so does
  a read of the list that began before the event. The browser then reads the list again for the rest.
- A change of the number sends only the number. An event with the whole bot would make each open tab read its lists of
  archived and managed bots again after every answer that is seen.
- The screen that shows the chat never draws that chat's mark, so no mark flashes up at each answer.
- The messages of a chat get their bots without the mark (`chatBots` in `packages/ui/src/client/chat-bots.ts`), so a
  mark that goes up or down draws no message of a long chat again.
- A clear that fails or is not heard back is made good: after ten seconds the browser asks again and reads the list
  again.
- "Mark unread" waits for a clear that is still on its way, which would otherwise take the new mark off.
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
- Search (Ctrl+K), a picture and the bot's computer at full size have no address, so the chat behind them counts as
  seen.
- A run that the provider refuses before the bot said a word, or a group member that could not answer, leaves a line in
  the chat and no mark. When the bot had said something first, its last words count and are sent.
- The answer to an owner who wrote while a routine ran is not checked for being finished.
- An archived bot keeps its number in the archived list, and its chat does not open. Restored, it shows the mark again.
- While a server from before this change still runs beside a new one, its events carry no counter. A tab that knows a
  counter then keeps its own number, for example after "Mark read" on the old server, until a new server sends the bot.
- The notification for an answer in a chat with a routine beside it waits until that routine has ended.
- A tab opened before this change shows the marks and clears none until it is loaded again.
- A card answered on the Inbox page keeps its number until the chat is opened.
- An answer read in a chat app stays marked in HeyGofer: the chat apps do not tell when a message was read.
- Answers from before this change have no mark.
