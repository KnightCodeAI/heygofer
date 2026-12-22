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

A post, mention or reaction in a private channel, a group message or a direct message starts a routine only when the
routine's account linked that chat, or when the Slack user who installed the app for the account is in it
(`conversations.members`; for a direct message, the user who wrote it). Slack names the channel's kind only with a
post, so for a mention or a reaction it is looked up with the account's own token. What cannot be looked up counts as
private.

## Consequences

An install without `groups:read` cannot look a private channel up, so a mention there starts no routine until the app
is installed again or the channel is linked. A lookup is kept for ten minutes, so a person who leaves a channel can
still have a routine start on it for that long. A mention in a public channel is missed when Slack does not answer the
lookup.
