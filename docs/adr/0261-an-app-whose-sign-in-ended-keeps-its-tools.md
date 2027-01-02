# 0261. An app whose sign-in ended keeps its tools and waits in the Inbox

- Status: accepted
- Code: `packages/core/src/connectors/app-tools.ts` (`appTools`, `resolveTool`),
  `packages/core/src/connectors/sign-in-notices.ts` (`NoticeWork`), `packages/core/src/connectors/account.ts`
  (`appSignInEnded`), `packages/core/src/inbox/inbox.ts` (`addOnce`, `closeEntries`)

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
- The item is filed and closed in `core`, in the transaction that writes the app's status, so it does not matter which
  process saw the change: the API, the worker, or a call to the owner's own app server. Open pages hear of it after the
  commit.
- An app's second account has an item of its own that names the account. A sign-in the owner has already replaced files
  nothing. While only the main account is ended, a call that names a second account still goes through.
- The red dot at Connect apps counts the apps with an open item, and not every app whose status says "reconnect": a
  sign-in the owner began and left has that status too, and nothing is wrong there.
- The sidebar asks the server for the number of those apps and not for the Inbox, which holds every item ever filed.
- An event that the service turned off has one open item for that app and event. The sync that subscribes the event
  again closes it.
- Items of the account have their own group in the Inbox, and one press opens the app. Account items from before this
  decision named no app, were never shown and could never close, so a migration closes them.
- A missed run is not repeated by itself: it is named in the chat, and the owner can press Test run.
