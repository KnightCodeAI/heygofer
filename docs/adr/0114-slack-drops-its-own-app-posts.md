# 0114. Slack channel posts from our own app are dropped

- Status: accepted
- Code: `packages/core/src/channels/slack-events.ts` (`slackChannelMessages`),
  `packages/core/src/routines/slack-trigger.ts` (`slackEvent`)

## Context

Bots reply in Slack channels under their own names, but every reply is posted by the same Slack app. Slack delivers
that post back as a `bot_message` in the channel, and other bots' posts are meant to reach the bots.

## Decision

A channel post whose `app_id` (or `bot_profile.app_id`) equals the delivery's `api_app_id` is dropped, for the chat and
for routines. Posts from other apps' bots still pass, named `bot:<name>`.

## Consequences

Without the check each bot reply comes back as a new message, the router hands it to a bot, and bots answer each other
in a loop.
