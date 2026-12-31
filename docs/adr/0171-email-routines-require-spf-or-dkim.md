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
- Cloudflare gives no DMARC verdict for the domain (`dmarc=none`) and the mail's only signature (DKIM) is the domain's,
  or
- SPF passed for that same address, all of it, and it is the envelope sender Cloudflare hands us with the mail.

The raw mail comes from the email-ingress forwarder, so the field is read here. Cloudflare puts its own on top of
whatever the sender wrote, so only the first one is read, and only when it is named `mx.cloudflare.net`. Cloudflare also
copies words of the sender into it, such as the name their server gave itself. So a field proves nothing when it has a
second DMARC result, a second SPF result for the envelope sender, a DMARC result after an SPF one, a property named
twice, a `;` or a word of Cloudflare's such as `header.s=` inside quotes or a comment, quotes that are not a whole
value, a comment stuck to a word, or a word that does not parse. Quotes and comments are read from left to right, so a
bracket inside quotes inside a comment ends the comment. A field like that proves nothing, and a From like that has no
sender. A mail with two From fields, or two addresses in one, has no sender either. Neither has a mail whose From is
longer than 8,192 characters, and so long a result field proves nothing. A mail whose head mixes line ends proves
nothing, because two readers can split it differently.

The signing domain is copied from the sender's signature too, and a name in DNS may hold a space. Example: a signature
of `acme.test header.x=b.attacker.test`, whose key the attacker publishes, reads as one of `acme.test`. So a signature
counts only when it has no property but the domain, the signer, the selector, the algorithm and a piece of the
signature, the last two hold no dot, and the signer is at that domain.

The signer (`header.i`) may even hold a `;`, which ends a result. Example: the signer
`a;dkim=pass header.d=acme.test;dkim=neutral header.i=@attacker.test` of a mail that `attacker.test` signed reads as
three signatures, one of them of `acme.test`. The sender cannot remove Cloudflare's own `dkim=` in front of it, nor the
`@attacker.test` at its end. So a signature counts only when it is the only one, and when nothing but DMARC's result and
an ARC result without properties stands beside it before the SPF results.

## Consequences

A sender filter cannot be passed by forging either address, by writing an Authentication-Results field into the mail,
or by having the domain sign another mail. What is proven is the domain; the part before the `@` is the domain's word.
What is left:

- a real mail of that person, sent again. A routine that already ran on it does not run again (ADR 0242), unless
  the signature leaves out the Message-ID and the copy carries a new one, or none;
- a domain whose own servers, or whose mail service, let one user write as another;
- whoever holds a signing key for any part of the domain, and text added below a signature that covers only the start.

A domain without DMARC whose mail goes out through a service that signs with the service's own name, alone or beside the
domain's, is not proven; the owner can let such a routine take unproven mail.

This rests on Cloudflare adding its field to every mail, as its documentation says. Without it, the sender's own field
would be the first one.

It also rests on Cloudflare ending the field with its two SPF results, one for the name the sending server gave and one
for the envelope sender, also when there is no SPF record. The one real field we have seen does. A sender whose mail
starts with a folded line can add words to the end of the field. Without any SPF result the field proves nothing about
the domain. But if Cloudflare ever left one of its results out, a sender could write that one, and prove any address. A
test in `mail-sender.test.ts` shows both. In the same way a signature rests on Cloudflare writing its own `dkim=` first,
naming the selector, and always writing one DMARC result, `none` included. That result must come after the signature.
Written before it, the sender's `;` could end the results before SPF early and hide the end of the attacker's name.

Another receiving server in front of the hook needs its own name here, or no mail is proven.
