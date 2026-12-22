# 0171. An email routine fires only on mail that is proven to be from its sender, by default

- Status: accepted
- Code: `packages/core/src/channels/mail-sender.ts` (`provenSender`, `writtenSender`),
  `packages/core/src/routines/email-trigger.ts` (`mailEvent`), `packages/core/src/channels/mail.ts` (`mailHeaders`)

## Context

Routines can fire on mail to a bot's address, optionally filtered by sender. Both addresses a mail names are trivial to
forge: the one in From, and the one the sending server gives (the envelope sender).

## Decision

The sender is the address in From, which is also what a person reads. By default a mail fires a routine only when the
server that receives our mail, Cloudflare, says in its Authentication-Results field that this address is genuine:

- DMARC passed for exactly the domain of that address, or
- SPF passed and the envelope sender is that same address, all of it.

A DKIM signature alone does not count: it says that a server of the domain signed something, not who wrote it. Example:
anyone with a Gmail account has mail signed by gmail.com, and can send a copy of it again as if from `boss@gmail.com`.

The raw mail comes from the email-ingress forwarder, so the field is read here. Cloudflare puts its own on top of
whatever the sender wrote, so only the first one is read, and only when it is named `mx.cloudflare.net`. Cloudflare
also copies words of the sender into it, such as the name their server gave itself. So a field with a second DMARC
result, a second SPF result for the envelope sender, a DMARC result after an SPF one, or a word that does not parse
proves nothing. A mail with two From fields, or two addresses in one, has no sender.

## Consequences

A sender filter cannot be passed by forging either address, by writing an Authentication-Results field into the mail,
or by having the domain sign another mail. What is left: a real mail of that person, sent again word for word, and a
domain whose own servers let one user write as another. A domain without DMARC whose mail goes out through a service
with its own envelope sender is not proven; the owner can let such a routine take unproven mail.

This rests on Cloudflare adding its field to every mail, as its documentation says. Without it, the sender's own field
would be the first one. Another receiving server in front of the hook needs its own name here, or no mail is proven.
