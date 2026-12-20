# 0171. An email routine fires only on mail that passes SPF or DKIM, by default

- Status: accepted
- Code: `packages/core/src/routines/email-trigger.ts` (`authenticated`, `mailEvent`), `packages/core/src/channels/mail.ts`
  (`mailHeaders`)

## Context

Routines can fire on mail to a bot's address, optionally filtered by sender, and a From header is trivial to forge.

## Decision

By default only mail whose receiving server's Authentication-Results header shows SPF or DKIM passing for the sender's
domain fires a routine; an event that cannot be authenticated is marked so. The raw mail comes from the email-ingress
forwarder, so headers are read here.

Cloudflare Email Routing puts its own Authentication-Results field on top of whatever the sender wrote, so only the
first one is read, and only when it is named `mx.cloudflare.net`. A pass counts when it is for the domain of the
address the trigger's sender filter compares: SPF of that address, a DKIM signature of its domain or a parent of it,
or DMARC of exactly its domain. A pass that names no domain counts for SPF only, which is always about that address. A
field that does not parse counts as no pass.

## Consequences

A sender filter cannot be bypassed by forging From, by writing an Authentication-Results field into the mail, or by
signing it with another domain's key. Trusting From alone would let anyone start the owner's routines.

This rests on Cloudflare adding its field to every mail. Another receiving server in front of the hook needs its own
name here, or every mail counts as not authenticated.
