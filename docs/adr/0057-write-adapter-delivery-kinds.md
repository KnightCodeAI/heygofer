# 0057. Each write adapter's retry kind follows what a second send would do

- Status: accepted
- Code: `packages/adapters/src/bots/connectors.ts` (`connectorAdapter`), `packages/adapters/src/bots/fleet.ts`
  (`fleetAdapter`), `packages/core/src/actions/actions.ts` (`WriteAdapter.kind`, `dispatch`),
  `packages/core/src/channels/mail.ts` (`sendMail`, `admitSend`)

## Context

Dispatch of an approved action may resend it after a crash or a lost response. A `WriteAdapter` declares `kind`:
`idempotent` (resending is safe), `reconcilable`, or `neither` (a lost response leaves the action `unknown` and it is
never retried). The kind is a one-word field; nothing checks it against what the adapter's `send` really does.

Example: `bot.add_server` resent after a timeout would register a second MCP server; an app tool's write
(`<app>.<tool>`, a Gmail send) whose response was lost may already have happened.

## Decision

- `bot.use_app` and the fleet's settings changes are `idempotent`: turning an app on, or applying the same settings,
  twice is the same change.
- `bot.add_server` and every `<app>.<tool>` write are `neither`: a second send makes a second effect, and a lost
  response may follow a completed write, so dispatch keeps it `unknown` rather than retrying.

An app call that fails is `unknown` only when it was a write that had been sent (`OutcomeUnknown`). A failed read, and a
call stopped before it was sent (no access, blocked, never signed in), is `failed`: nothing was done. A sign-in that
turns out to have ended while a write was being sent leaves it `unknown`, since the refusal may follow the write; a
GraphQL server's 401 or 403 answers the write itself, so it is `failed`. Either way the bot gets the app's own words,
cut to 2,000 characters, so it can correct a wrong argument or tell the owner what is missing: as the tool's answer, or
in the note that follows an approval. Both are fenced as outside text. They are never an error result, because error
results pass the fence.

The kind also decides what a plain failure means. `neither` is sent again only when its adapter says `retryable: true`,
which claims that nothing went out; a failure that says nothing is `failed`. `idempotent` is sent again unless it says
`retryable: false`, and ten sends at most. Before, a failure that said nothing was sent again whatever the kind: a
credentialed POST answered with HTTP 400, or a comment GitHub refused, went out every two minutes with no end. An HTTP
answer of 5xx or 408, a connection that broke after the request left, or any failure after a redirect (the write was
answered, the page it led to was not) is `OutcomeUnknown` for `vault.call` and `github.comment`, as it is for an app
call. The one exception is the 307 or 308 GitHub gives for a renamed repository: it says the comment was not taken, so
the comment is posted once more at the new address, on the same host, and that answer decides. While a send still holds
its lease, a second delivery is `pending`, so the backup job comes back for it; once the lease has passed the outcome is
`unknown`, and `deliverAction` tells the bot, whichever process finds out. The lease is 3 minutes, and the try pushes it
on every 30 seconds while it runs, for 20 minutes at most. So a slow app call of 13 minutes is not taken for cut off,
and after a crash the next delivery comes within minutes. The limit is there because not every send has a deadline.
Example: a server answers a credentialed POST one byte a minute and never ends. Without the limit the lease would live
as long as the process, and nobody would hear that the write may have run. 20 minutes is more than the longest send that
has a deadline takes: an app call with a panel, about 15.

A try that is cut off, by the limit or because the database was gone for 3 minutes for that one process, can still end
later. It is then told twice: first that it was cut off, then what came of it. The bot has heard by then that the write
is not sent again on its own, so a late success is told too, a late "not taken, try later" is stored as `failed`, not
`pending`, and a late unknown outcome is not told again.

The bot hears an outcome through a note that is stored in the same transaction as the outcome (`GateContext.tell`), and
the one delivery whose write changes the row stores it. Example: the process is killed right after GitHub took the
comment. Either both the outcome and its note are there, and the recovery scan opens the bot for the note, or neither
is, and the next delivery finds the lease that ran out. A write that went through has a note only when a chat app waits
for an answer, or when the bot was told before that it was cut off, also for a try inside a tool call. An adapter that
tells its own success (`tellsDone`, or an approved app or vault call) gets no second note. The try inside the tool call
answers the call itself, so its unknown outcome has none. When the owner stopped the run meanwhile, that answer reaches
nobody, and we leave it so: a note would start the bot again right after the owner stopped it. The backup job is queued
before the action is marked approved, and drops an action that never was: queued after, a crash between the two left an
approved action that nothing sent and nobody heard about. For the same reason the job queues its next run before it
sends: a send that hangs in the job itself would otherwise have nobody to find its lease run out. The delivery that
settles the action takes that run away. That run always comes after 2 minutes, whatever failed before, so the owner
hears of a send that died soon. A delivery that throws is logged and counted in the next run, which is its retry; ADR
0088 says how long that waits and when the job gives up. Left to throw, the job row would stay in the queue for good,
because the queue takes a running job's key and its tries away when its next run is queued.

`github.comment` and `email.send` say `retryable: true` when nothing was taken and it may be later: GitHub or the mail
provider could not be reached, answered 429 (GitHub also says it with a 403), or failed before the comment itself was
asked for. Any other refusal is `failed`, with the provider's words. A mail sender throws `MailNotSent` for both and
anything else for a mail that may have gone out. A comment goes through the installation GitHub names for its
repository, and only when that installation is linked to the account: an account can hold several. A repository where
somebody else installed the app gets the same answer as one without it, since the difference tells a stranger that a
private repository exists.

Only the try inside the tool call has a call waiting for its answer. So when any other one ends `unknown`, or a process
died during a try, the bot is told, also for an action that ran without an approval. A mail the provider did not take is
not counted as sent: counted, each try would dilute the bounce rate that pauses an account, and the address would pass
as one the owner has written to.

A provider that says at once that the address bounced returns that (`undelivered`), and does not throw. The bot hears
it, and it counts as a bounce. The provider also refuses mail to an address on its block list (400, code 10205), which
an address gets on after a bounce or a spam complaint, for any account's mail. The sender returns that as `suppressed`.
It is taken off the count of sent mail, but not off the day's quota of new addresses: free, a bot could ask about any
number of them. Its row is marked `refused`, so mail from that address does not start the bot. The same code also means
that the address the mail is from is blocked, so the bot is told both.

The sign-in form sends through the same provider and must not show any of this: anyone could then ask it whether a
mailbox exists. The server logs each sign-in mail that was not delivered, with the provider's status and codes, not its
words, which may quote the mail and its code, and a keyed hash in place of the address. A run of them for many addresses
means that the sending address is blocked.

The rejected alternative is a blanket retry policy; it double-sends anything not naturally idempotent.

## Consequences

Retries are safe where declared. An action of kind `neither` whose response is lost stays unknown and the owner sees
that instead of a duplicate. Changing a `neither` adapter to `idempotent` to "fix" unknown outcomes would send emails
and app writes twice, and add a server twice.
