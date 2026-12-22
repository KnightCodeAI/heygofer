# 0247. A private Slack post reaches only the routines of accounts that may read it

- Status: accepted
- Code: `packages/adapters/src/channels/slack-fields.ts` (`slackFields`),
  `packages/core/src/routines/slack-trigger.ts` (`slackMatches`)

## Context

Several accounts can install the Slack app in one workspace, and Slack sends each event once for the app. A routine on
Slack is found by its workspace, so an event goes to the routines of all of them. For a public channel that shows what
anyone in the workspace can read. Example of the harm elsewhere: one account's owner invites the app to #hr-cases, and
another account's routine on "any message" starts on its posts.

## Decision

A post, mention or reaction in a private channel, a group message or a direct message starts a routine only when one of
these holds:

- The routine's account linked that chat.
- The Slack user who installed the app for the account wrote or reacted there themselves.
- That user is in the channel (`conversations.members`).

Slack names the channel's kind with a post, and that decides. With a mention or a reaction it does not, so the kind is
looked up with the account's own token. What cannot be looked up counts as private.

## Consequences

An install without `groups:read` cannot look a private channel up, so someone else's mention or reaction there starts no
routine until the app is installed again or the channel is linked. What Slack answered about a channel's kind, or that a
person is in it, is kept for ten minutes. So a person who leaves a channel, and a mention or reaction in a channel that
was just made private, can still start a routine for that long. A mention in a public channel is missed when Slack does
not answer the lookup.
