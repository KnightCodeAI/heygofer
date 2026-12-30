# 0238. A refused call that no button handles is said by the shell

- Status: accepted
- Code: `packages/ui/src/shell/unhandled.ts`, `packages/ui/src/primitives/Toast.tsx` (`present`),
  `packages/protocol/src/api.ts` (`call`)

## Context

About 70 buttons and switches call the API without handling a refusal. When one failed, nothing on the screen said so:
a room rule looked saved and was gone on the next load.

## Decision

- One listener for `unhandledrejection` in the shell shows "That did not work" with the server's reason, for an
  `ApiError` only. The same reason is not shown again within 5 seconds.
- A call that never reached the server is an `ApiError` too (`unreachable`), so it has words a person can read.
- A button that can say something more useful catches the refusal itself, and the listener stays silent.
- A 401 is said as "You are signed out", with a button that loads the sign-in page. Loading it empties the message
  boxes, so the notice says so when one holds something. Another refusal while the live connection is signed out, or
  within 20 seconds of a 401, adds its reason to that notice and does not replace it: the connection can outlive the
  session by about 30 seconds (the server then closes it with 4401), and the notice itself stays for 9 seconds. The
  chats already loaded stay on the page until it is reloaded.
- The live connection (`packages/ui/src/client/socket.ts`) stops at a 401. It tries once more when something is sent or
  the tab is used again, so a tab goes on after a sign-in in another one. Messages and answers wait for that; a Stop or
  Retry does not, since it could reach a later run, and the notice says that it "did not go through".
- When the server ends a connection because its sign-in ended, it drops the frames that still wait there. A Stop or
  Retry among them is answered with an error first, `dropped_stop` or `dropped_retry`, and the notice says that it "did
  not go through". Example: a tab goes on with the cookie of a newer sign-in, so it sees no 401 and no notice, while the
  run it wanted stopped goes on. A Stop still on its way when the server closes gets no answer, so the client also
  counts one it sent less than 10 seconds before a close with 4401. For that one the notice says "may not have gone
  through", since the server may have taken it. The notice comes once: when the tab is connected again, or within the
  notice of being signed out. One notice for both kinds says "may not". The tab does not send the Stop again, since it
  could reach a later run.
- The desktop app asks for a fresh ticket before it passes a 401 on (`apps/desktop/src/renderer/backend.ts`): a ticket
  it kept too long is refused the same way as an ended session.
- A call the app makes by itself, not for a click, must catch its refusal; `useResource` and `usePromise` do when the
  call is awaited.
- Each message and answer ends with the server's word for it: `submit` and `answer` of the live connection give a
  promise that fails when the server refuses that one, by request id, also for a frame it cannot read. The composer then
  puts the message back, and the shell says why. A Stop or Retry that fails has no request id and is said as a plain
  failure.
- The server refuses only what it did not store, since the person is told to send it again. Once an input is stored
  (`packages/adapters/src/runs/wake.ts`, `wakeRun`) it is accepted: when its bot cannot take it, that is logged and the
  bot is woken again, up to three times. After that, or when the server stopped meanwhile, the recovery scan opens
  the bot for an input that is one to ten minutes old, but not a paused bot for work it would leave. An older one waits
  for the next thing that wakes the bot. The chat does not say so: only an open bot writes to its chat.
- A bot takes its stored inputs one pass at a time, so a Stop cannot reach the run of a message sent after it. No
  tool or hook of a bot waits for a wake (`wakeBot` returns at once): the Stop in a pass waits for the bot's tools, and
  a bot is open only after its first pass.
- A Retry that finds other work going is dropped, and the chat says so. Put back, it would retry the wrong run.
- A notice gets an id of its own when it comes while the last one is leaving (`packages/ui/src/primitives/Toast.tsx`):
  the library (sileo 0.1.6) removes a leaving notice by id, and all of them had the same one.

## Consequences

A new button needs no code to report a plain failure. A background call without a catch would show a message nobody
asked for.
