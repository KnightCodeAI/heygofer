# 0113. Mail is always outside text, and only mail from known senders starts a run

- Status: accepted
- Code: `packages/core/src/channels/inbound.ts` (`receiveMail`, `keepAttachments`), `packages/core/src/mail/inbox.ts` (`mayStartBot`, `recordCorrespondent`), `keepMail`, `inboxTools`)

## Context

Anyone can send mail to the account's address. A run costs the owner money, routing with the router model costs
money, attachments cost storage, and an envelope sender is trivially forged.

## Decision

- Every mail is kept in the bot's inbox. Only mail from the owner or from someone the account's bots wrote to, or
  mail an email routine matches, goes to the bot's thread; anyone else's only waits in the inbox.
- Mail is always delivered as outside text, even from the owner's address: the envelope proves nothing about who
  wrote it.
- Whether the sender may start the bot is asked before the sender is recorded as a correspondent, so writing first
  never counts as being written to.
- Mail to the account's address is routed to the bot whose mail it answers, else the bot that wrote with the sender
  lately, else the router model only for a known sender, else the main bot. A stranger's mail never pays for routing.
- A redelivered mail (same message id) is kept once, starts nothing twice, and goes to the bot it went to before.
- Attachments are stored as library files only for mail that starts the bot; others are only named.

Mail starts the bot only when it comes from the owner's own address or someone the account's bots wrote to; the rest
waits in the inbox for `read_email`, fenced as data. A redelivered Message-ID starts nothing twice (ADR 0248), and a bot
keeps at most 500 mails a day, so a flood that starts nothing stops being kept.

## Consequences

A stranger cannot spend the owner's money or storage, and forged owner mail gets no owner authority. Recording the
correspondent before the check would let any first mail start a run.
