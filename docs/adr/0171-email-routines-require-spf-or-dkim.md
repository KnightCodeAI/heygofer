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
- Cloudflare gives no DMARC verdict for the domain (`dmarc=none`) and the domain signed the mail itself (DKIM), or
- SPF passed for that same address, all of it, and it is the envelope sender Cloudflare hands us with the mail.

The raw mail comes from the email-ingress forwarder, so the field is read here. Cloudflare puts its own on top of
whatever the sender wrote, so only the first one is read, and only when it is named `mx.cloudflare.net`. Cloudflare also
copies words of the sender into it, such as the name their server gave itself. So a field proves nothing when it has a
second DMARC result, a second SPF result for the envelope sender, a DMARC result after an SPF one, a property named
twice, a `;` inside quotes or a comment, or a word that does not parse. Without any SPF result it proves nothing about
the domain: Cloudflare writes that result last, so nobody can tell where its words end and the sender's begin. A mail with two From fields, or two addresses in
one, has no sender. A mail whose head mixes line ends proves nothing, because two readers can split it differently.

## Consequences

A sender filter cannot be passed by forging either address, by writing an Authentication-Results field into the mail,
or by having the domain sign another mail. What is proven is the domain; the part before the `@` is the domain's word.
What is left:

- a real mail of that person, sent again. A routine that already ran on it does not run again (ADR 0242), unless
  the signature leaves out the Message-ID and the copy carries a new one;
- a domain whose own servers, or whose mail service, let one user write as another;
- whoever holds a signing key for any part of the domain, and text added below a signature that covers only the start.

A domain without DMARC whose mail goes out through a service that signs with the service's own name is not proven; the
owner can let such a routine take unproven mail.

This rests on Cloudflare adding its field to every mail, as its documentation says. Without it, the sender's own field
would be the first one. Another receiving server in front of the hook needs its own name here, or no mail is proven.
