# 0241. The Google and GitHub sign-in cookie holds a secret, and the state is its hash

- Status: accepted
- Code: `packages/core/src/auth/oauth.ts` (`startOAuth`, `completeOAuth`, `spendCodes`), the `/auth/*` fallback in
  `apps/api/src/app.ts`

## Context

The cookie used to hold the state itself, and the code was exchanged with the client secret alone. A callback address
holds a code and a state, and it can end up in a proxy's log or a browser's history. Anyone who read an unused code
there could start a sign-in of their own, then call the callback with their own state and the other person's code, and
be signed in as that person.

## Decision

Each sign-in makes one random secret, kept only in the cookie. The state is a hash of it, and so is the PKCE challenge
sent to the provider, over a different text. The callback accepts a state only with the secret it came from, and the
exchange sends the secret as the code's verifier, so the provider refuses a code another browser started.

The secret is not stored: `oauth_states` holds the state, from which it cannot be worked out.

The cookie lives an hour and the stored state ten minutes. With the same life, the cookie went first, and the person
lost where they were going along with it; now a sign-in that took too long still knows.

Somebody could still start a sign-in, have another person approve it, read the code from that person's callback address,
and finish it themselves: the cookie and the state are their own. So a code belongs to the first browser that brings it,
whether its cookie matches or not. `oauth_codes` keeps a hash of each for at least an hour, and a code seen before is
refused. The hash is over the code's letters and digits in lower case, so the same code in capitals or with a space
after it is still the same code. The state cannot do this job, since whoever writes the link can leave it out or change
it. A code brought to any address below the callback counts as well: GitHub may send one there. An address that names
two codes or two states, or a code with a space or anything but visible ASCII in it, is nobody's sign-in, and spends the
first eight and the last eight codes in it: a provider adds its own at one end, and without a limit one request could
store two thousand rows. The rows are written in one order, so two such requests wait for each other and neither is undone.

A callback whose cookie does not match also deletes the stored state, and leaves the cookie. With two tabs, the last one
started works.

What is left, for somebody who starts a sign-in and gets another person to approve it:

- A code that never reaches this server: the connection dropped, the link asked for it in the address's fragment, the
  address was longer than the server, or a proxy in front of it, takes, or it went to another registered callback or to
  a subdomain. So register one callback address, with wildcard matching off.
- A code that reaches the server while its database is down, so nothing is stored.
- A starter who reads the address before it reaches the server, for example through a browser extension, and is first.

Either way they have to use it within the ten minutes a sign-in lives.

## Consequences

Putting the state back in the cookie would give away nothing a test of the state alone could see, and would lose the
check on the code. A sign-in under way while a server takes this change says it expired, once.
