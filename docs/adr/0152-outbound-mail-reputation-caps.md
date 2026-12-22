# 0152. Mail to new recipients is capped per account to protect the shared domain

- Status: accepted
- Code: `packages/core/src/channels/mail.ts` (`admitSend`, `recordBounce`, `recordReturnedMail`, `recordCorrespondent`)

## Context

All accounts send from one mail domain, whose reputation they share.

## Decision

Mail to people who have not written to the account's bots is capped at 50 recipients a day; replies to correspondents
are not capped. A bounce rate above 5% (after enough mail to judge) pauses the account's outbound mail for
a day. Anyone can write to the account's address as `mailer-daemon`, so a returned mail counts only when it names the
Message-ID of a mail the account sent, and once for each; a notice of delay or of reading does not count. The account's
`mail_health` row is locked for the check and record, so two processes cannot both take the 50th place.

## Consequences

One account cannot burn the domain's reputation for everyone. A stranger cannot pause an account's mail with made-up
returns; anyone who saw a mail of a bot knows its id, and can have it counted once. The counts are for the life of the
account, so near the limit each such return pauses it for another day.

Most real returns go to Cloudflare, which sends the bots' mail under its own return address, and are not counted here.
What counts is mostly what the mail service says at once when it takes the mail.
