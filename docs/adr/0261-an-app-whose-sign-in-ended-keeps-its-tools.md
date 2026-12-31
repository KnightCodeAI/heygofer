# 0261. An app whose sign-in ended keeps its tools and waits in the Inbox

- Status: accepted
- Code: `packages/core/src/connectors/app-tools.ts` (`appTools`, `resolveTool`),
  `packages/adapters/src/bots/inbox.ts` (`appSignInEnded`, `closeAppSignIn`), `packages/core/src/inbox/inbox.ts`
  (`addOnce`)

## Context

When the service that holds an app's sign-in said that it ended, the bots lost that app's tools at once. A routine
that reads Gmail every morning then had no Gmail tool to call. It could not fail, so it ended with nothing to say, and
the owner saw "nothing new" and a green "Done" each day. The rule that a run which could not read an app shows as
failed only works when the run can try the read.

The only notice was an Inbox item that belongs to the account and to no bot, and the Inbox listed items by bot, so it
was never shown.

## Decision

- An app that was connected once keeps its tools while its sign-in is ended. Each call is refused with that reason, and
  a read counts as a failed read, so a silent run shows as failed and the chat says why.
- Whatever finds the end of a sign-in, a notice from the service or a bot's call, files the same Inbox item, once while
  it is open. Connecting the app again, or disconnecting it, closes the item.
- Items of the account have their own group in the Inbox, and one press opens the app.
- A missed run is not repeated by itself: it is named in the chat, and the owner can press Test run.
