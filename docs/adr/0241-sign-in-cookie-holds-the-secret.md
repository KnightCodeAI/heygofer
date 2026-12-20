# 0241. The Google and GitHub sign-in cookie holds a secret, and the state is its hash

- Status: accepted
- Code: `packages/core/src/auth/oauth.ts` (`startOAuth`, `completeOAuth`, `stateOf`)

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

A callback whose cookie does not match deletes the stored state, and leaves the cookie. Otherwise somebody could start
a sign-in, have another person approve it, read the code from that person's callback address, and finish it themselves.
A leaked address can now cancel a sign-in and never finish one. With two tabs, the last one started works.

## Consequences

Putting the state back in the cookie would give away nothing a test of the state alone could see, and would lose the
check on the code. A sign-in under way while a server takes this change says it expired, once.
