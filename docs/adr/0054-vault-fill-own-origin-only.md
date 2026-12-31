# 0054. Vault values are filled on the server, only into the item's own origin, and never returned

- Status: accepted
- Code: `packages/adapters/src/computers/screen-actions.ts` (`computerFillLogin`, `computerFillCard`)

## Context

Bots sign in and pay on websites with the owner's saved logins and cards. A page the bot reads may be a look-alike
site, and anything returned to the model can leak through its replies or tools.

## Decision

- A login field is filled server-side, only when the page's location matches the item's origin (or an origin the owner
  allowed); otherwise the fill is refused with guidance.
- Card fields are filled only for an approved purchase.
- The value goes to the bridge as a masked `secret`; the result carries only the URL and a "Filled the ..." line.

## Consequences

A phishing page gets nothing, and the model never sees a secret. Returning the value, or skipping the origin check for
convenience, exposes the owner's credentials to any page the bot is steered to.
