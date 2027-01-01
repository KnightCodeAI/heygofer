# 0247. A private Slack post reaches only the routines of accounts that may read it

- Status: accepted
- Code: `packages/adapters/src/channels/slack-fields.ts` (`slackFields`),
  `packages/adapters/src/providers/messaging/slack/index.ts` (`kept`, `isPublic`, `isMember`),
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
looked up: with the account's own token, unless an answer from another account of the workspace is still kept. What
cannot be looked up counts as private.

## Consequences

An install without `groups:read` cannot look a private channel up, so what someone else writes there starts no routine
until the app is installed again or the channel is linked. An answer another account got while it lasts does serve it,
since it is about the person and the channel. Without `channels:read` the same goes for someone else's mentions and
reactions in public channels. On any install it goes for someone else's mention or reaction in a group message, someone
else's reaction on a file, and everything someone else does in a private channel with more than 20,000 members.

A lookup whose connection drops, or that gets an error page or a fault of Slack's own (`internal_error`, `fatal_error`,
`service_unavailable`), is asked once more at once. A lookup has five seconds. A channel's members come in pages of a
thousand: each page has five seconds, and all of them 15. With five seconds for all, a channel of 15,000 members at 0.4
seconds a page never came to an end, and each post in it began again from the first page. A channel whose members cannot
be read in 15 seconds is missed like one with more than 20,000. That one is not read again for a minute. After a read
that ran out of time, only the next 20 seconds from its start use the same answer: Slack may only have been slow for a
moment, and the posts after that must be heard again. A channel that always takes longer is read for 15 of every 20
seconds in which someone writes there.

When there is no answer in time, or when Slack refuses, for example because the limit is passed, all the account's
routines miss that event: any event in a private channel, and mentions and reactions in a public one. A routine that
names its channel (`#deploys`, not its id) also misses any post in a public one while the name cannot be looked up. It
is not asked again for each routine.

An event remembers two things while it goes through the accounts. The first is how often each question got no answer in
time. The accounts it waited for miss the event, and after the third time no other account asks for that event: that
says something about Slack and not about an account's token. Example: Slack answers nothing for eight seconds and twelve
accounts listen. Two of them miss the posts of that time and ten hear them. Asked only once, no account heard them. When
Slack answers nothing for longer than two waits, about ten seconds, no account hears them. So when Slack is down an
event costs three waits of five seconds for each question (the channel, its members, the writer's name), not one for
each account. A wait for any page of the members is a wait for the members. Counted for each page, a channel of eight
pages, each unanswered twice, held one post for 90 seconds. The second is the pages of members it has read: each
account's person is looked for in the same pages. An event that waits for a lookup another event began remembers what
that one learned. A large channel's pages are read once for an event, in 15 seconds, and once more when the page that
ran out of time was already out before the event came; the 15 seconds start again only after an account's person was
found and the next one's was not, or after a page that got no answer. Other questions, and events that have not asked
yet, still ask: a name that comes late, or one slow page of a large channel's members, must not hide what Slack would
answer. A refusal counts for its own account only.

Slack limits these lookups for the whole workspace, at about 50 a minute for a channel's kind. One answer gives both a
channel's kind and its name, and both are kept. An answer serves every account: it is a fact about the workspace, and
every account's token is the same app's. Example: six accounts, and ten channels with a reaction every minute. Kept for
each account that was 60 lookups a minute, and past the limit every account missed events; kept once it is 10. Only a
finished answer is shared: while a lookup runs, another account asks for itself, because the first one's token may no
longer work. That a person is in a channel is kept for ten minutes, that they are not, and the channel's kind, for one.
Not found in a read that ran out of time is kept for twenty seconds only, and what an event has read in full itself
counts before it. All count from when Slack was asked, and an answer never takes the place of one that was asked for
later, nor one that ran out of time the place of a full one that still holds. So an account whose person left a channel
still hears what is written there for up to ten minutes. For a minute after a channel is made private, a mention or
reaction there can reach other accounts' routines, a post that mentions the app included. For a minute after it is made
public, or after the person joined, what others do there can be missed.
