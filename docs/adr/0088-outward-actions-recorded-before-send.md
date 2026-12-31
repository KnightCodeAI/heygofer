# 0088. Outward actions are recorded, claimed and marked unknown before each send

- Status: accepted
- Code: `packages/core/src/actions/actions.ts` (`recordAction`, `dispatch`, `SENDING_MS`, `SEND_MAX_MS`,
  `WriteAdapter.kind`), `packages/core/src/approvals/gate.ts` (`answerApproval`, `deliverAction`,
  `giveUpDelivery`)

## Context

A bot's email, post or purchase must not go out twice, and any process may deliver it (the direct delivery, the backup
delivery job, a retry after a crash). Two failure traces:

- The process sends the email, then dies before storing "sent". A retry that trusts the stored "pending" sends again.
- Two processes pick up the same approved action at once and both send.

## Decision

- Every outward write is committed as a record (stable id, intent, approval, state) before it is sent.
- Before a send, one conditional `UPDATE` claims the action: it sets the state to `unknown`, bumps `attempts` and sets
  `sending_until`, and matches only the state and attempt count the deliverer read and no live claim. Only one
  deliverer's claim lands; the others leave the action alone until that claim settles or lapses.
- The claim lasts `SENDING_MS` (3 minutes), and the sender pushes it on every 30 seconds while the send runs, for
  `SEND_MAX_MS` (20 minutes) at most, so an expired claim means the sender is gone or hangs. ADR 0057 says what a try
  that ends after that may still store.
- While the claim is alive the card says "Sending…", although the state is already `unknown`.
- A crash mid-send leaves `unknown`, resolved by the adapter's kind: `reconcilable` checks the destination first,
  `idempotent` sends again with the same id, `neither` is never sent again; the card says "May have run" and the bot
  tells the owner.
- A delivery job that throws before it could settle the action runs again after 2 minutes, then twice as long each time,
  at most 4 hours. After 13 throws, about a day, it gives up: the action is stored as failed (or unknown, when a send
  had begun) and the bot tells the owner. Counting alone gave up after 48 minutes and told nobody. While the last send
  may still be running, the job looks again every 2 minutes, sends nothing more, and gives up when that send's claim has
  run out.
- No transaction is held open across a send.

Rejected: send-then-record (duplicates after a crash) and a transaction or row lock spanning the network call (holds
connections for the length of a slow send).

## Consequences

An action is sent at most once unless its destination deduplicates. The cost is an `unknown` outcome the owner may have
to resolve for `neither` adapters. Moving the `unknown` write after the send, dropping the attempt-count match, or
no longer pushing the claim on during a send brings back double sends. `packages/adapters/test/runtime.test.ts`
covers the crash mid-send.
