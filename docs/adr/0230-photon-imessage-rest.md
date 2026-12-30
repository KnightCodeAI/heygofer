# 0230. iMessage through Photon uses its REST API, not the gRPC SDK, and stays beside BlueBubbles

- Status: accepted
- Code: `packages/adapters/src/providers/messaging/imessage/photon.ts`, `imessage/index.ts`

## Context

BlueBubbles needs a Mac that stays on, signed in to Messages. Most owners have no such Mac. Photon runs the Apple
side for them: a free project gives the owner a shared number they text. Photon has two APIs. "Stable" sends only
through a gRPC SDK (`spectrum-ts`), a new dependency. The 2.0 API is plain REST with Standard Webhooks, like every
other chat app here, but it is labelled a preview, and its guides say tapbacks are "only on Stable for now" while its
schema accepts a `reaction` message.

## Decision

Photon is the first iMessage option in Settings, on the 2.0 REST API: `POST /projects/{id}/messages` for text and
reactions, and a webhook destination HeyGofer registers when the owner connects. Its signing secret is kept with the
project's key. BlueBubbles stays as the second option for an owner with a Mac, who keeps their own Apple ID and
group chats. One account uses one of the two; a chat's id says which (`photon:` before the space id). We rejected
the Stable SDK, which adds a dependency for a transport no other chat app uses.

## Consequences

A shared Photon line cannot text first. In a group everyone's words are outside text, the owner's too, because Photon
does not say which member is the owner in a way HeyGofer can link. HeyGofer learns the line's sender id from the first
inbound message, so the owner texts once before the bot can answer. If Photon changes the 2.0 API, only `photon.ts`
moves. A reaction Photon does not deliver as a tapback turns into a few words of reply, as with other chat apps.
