# Deploying HeyGofer

HeyGofer runs as two Node processes built from one image (`infra/Dockerfile`): `bots-api` (the HTTP API,
the sockets and the web app, `apps/web/dist`) and `bots-worker` (jobs, alarms and bots woken by them), on
PostgreSQL and an S3-compatible bucket. The hosted service runs on Railway; self-hosters use the same image with
`docker compose` (`infra/README.md`). Users' computers run on E2B (or Docker through the computer supervisor when
self-hosted). Cloudflare is used for DNS and mail only.

## Services

`infra/railway/README.md` is the Railway project to set up once: the `Postgres` and `Bucket` services, the `api`
and `worker` services (start commands, the pre-deploy migration on `api`, health checks, draining) and the shared
variables. Migrations run only before an `api` deploy, so a release with migrations deploys `worker` after `api`.

## Settings

Set as service variables, never committed. The required ones are in the Railway guide; the rest are listed with their
meaning in `infra/compose/.env.example`. The hosted service also sets:

| Setting | What it is |
| --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth app for sign-in |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth client for sign-in |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET` | The HeyGofer GitHub App (its key as GitHub issues it, PKCS#1, or PKCS#8) |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | The distributed Slack app |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` | The HeyGofer Telegram bot |
| `DISCORD_BOT_TOKEN` | The HeyGofer Discord app (enable the Message Content intent); one API process holds its gateway |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | The WhatsApp Cloud API number; its webhook is `/hooks/whatsapp` |
| `TEAMS_APP_ID`, `TEAMS_APP_PASSWORD` (`TEAMS_TENANT_ID` for a single-tenant app) | The Azure Bot for Microsoft Teams; its messaging endpoint is `/hooks/teams` |
| `GOOGLE_CHAT_AUDIENCE`, `GOOGLE_CHAT_SERVICE_ACCOUNT` (`GOOGLE_CHAT_PROJECT_NUMBER` for an app built as a Workspace add-on) | The Google Chat app: its project number (or, for an add-on, its endpoint address), and its service account's key file (JSON); its endpoint is `/hooks/googlechat` |
| `COMPOSIO_API_KEY`, `COMPOSIO_WEBHOOK_SECRET` | Composio, the long-tail connector source |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PLAN_PRICE`, `STRIPE_TOPUP_PRODUCT` | Billing |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push |
| `E2B_API_KEY` | The users' computers |
| `EXA_API_KEY` | Optional: web search works without it, with lower limits |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN`, `MAIL_DOMAIN` | Outbound mail (below); the token needs Email Sending: Edit |
| `INBOUND_MAIL_SECRET` | Signs the forwarding Worker's deliveries to `/hooks/email` |

`SIGNUPS=open` for the hosted service. No `BOTS_DEV_*` setting and no `COMPUTER_PROVIDER=fake` may ever be set outside
development.

## DNS and mail

The app's domain is a CNAME to the `api` service's Railway domain (its Networking tab shows the record), in the
`knightcode.dev` zone. MCP App panels are served from a sibling name, `sandbox-<app host>` (for `bots.knightcode.dev`,
`sandbox-bots.knightcode.dev`): add it to the `api` service as a second custom domain with its own CNAME, or set
`SANDBOX_ORIGIN` to another origin that reaches `api`. Without it an app's panel never loads. The desktop app talks to
`https://bots.knightcode.dev` unless started with `HEYGOFER_ORIGIN` set.

Mail goes through Cloudflare. Outbound: Email Sending enabled for `MAIL_DOMAIN` (`wrangler email sending enable
<domain>`), which adds its own `cf-bounce` MX, SPF and DKIM records and `_dmarc`. Inbound: the forwarding Worker in
`infra/email-ingress` (deployed by hand with `INBOUND_MAIL_SECRET`, the same value as the API's) posts each
message to `/hooks/email`; Email Routing's catch-all rule on the mail domain sends every address to it.

A catch-all rule exists only for a zone's apex domain, and bot addresses are made as bots are, so inbound mail needs
the mail domain to be a zone of its own (the planned `knightbot.dev`). On a subdomain such as `bots.knightcode.dev`
only outbound mail works.

## Third-party setup

Each service sends its webhooks to the app's origin (`APP_ORIGIN`):

| Service | Endpoint |
| --- | --- |
| GitHub App webhook | `/hooks/github` |
| Slack Events API | `/hooks/slack` |
| Slack Interactivity (the Request URL; choice buttons in DMs) | `/hooks/slack` |
| Slack OAuth redirect | `/auth/slack/callback` |
| Telegram `setWebhook` (with the secret token) | `/hooks/telegram` |
| Stripe webhook | `/hooks/stripe` |
| Composio webhook | `/hooks/composio` |
| GitHub and Google OAuth callbacks (only these; on GitHub with wildcard matching off) | `/auth/github/callback`, `/auth/google/callback` |

The Stripe webhook needs these events: `checkout.session.completed`, `checkout.session.async_payment_succeeded` (a
top-up paid by bank debit, which arrives days later), `customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed` and `charge.refunded`.

Turn the Telegram bot's privacy mode off (BotFather, `/setprivacy`, Disable). With it on, Telegram passes a group
only commands and replies to the bot: a link code sent in a group never arrives, and neither do mentions or a
listening room's talk. A group that added the bot while privacy was on must remove and re-add it.

The Slack app subscribes to the bot events `app_mention`, `message.channels`, `message.groups`, `message.im` and
`reaction_added`: posts in public and private channels are how a linked channel reaches its bot. An app made before
`files:read`, `groups:history`, `groups:read` and `message.groups` were in `infra/slack-app.yml` needs them added
(api.slack.com/apps, App Manifest) before this version asks for them, and each workspace then reinstalls it: until it
does, its bots cannot open files sent to them, posts in a private channel do not arrive, and a mention or reaction
there starts routines only when the channel is linked or the person who installed the app wrote it. An app listed in the
Slack Marketplace needs Slack's approval of the new scopes first; until then an install fails with `unapproved_scope`. A
workspace installed before the `channels:read` scope was added lists its linked channels by id until it is reinstalled,
and there someone else's mention or reaction starts no routine; one installed before `reactions:read` never sees an
emoji reaction (routines on a reaction do not fire) until it is reinstalled, and one installed before `reactions:write`
gets a few words of reply where the bot would have reacted.

## Human tasks

These need a person, an account owner's decision or a contract, and are not done by any automation here:

- Create the Railway project from `infra/railway/README.md` and set every setting.
- Point the app's domain at the `api` service; enable Email Sending for the mail domain, and for inbound mail make
  the mail domain its own zone, deploy the forwarding Worker and add the catch-all rule.
- Register the GitHub OAuth app and the GitHub App, the Google OAuth client (with app verification for sensitive
  scopes), the Slack app and the Telegram bot, and set their settings.
- Open the Composio account and confirm its current pricing and how a toolkit's auth config is chosen. The v3 API
  shapes the Composio provider reads are compared with the test emulator daily by the `Composio contract` workflow,
  which needs the `COMPOSIO_TEST_API_KEY` repository secret (a key of a Composio test project) and files an issue
  when they differ.
- Create the Stripe plan price and top-up product.
- Accept the providers' terms and enter any payment details; automation never does.

## Staging

The Railway project `kc-bots-staging` is a deployed copy at `https://railway-staging.bots.knightcode.dev`, with its own
database, bucket and settings, computers on E2B, and mail from `bots.knightcode.dev`. From the repository root, linked
to that project:

```sh
railway up --service api --detach      # runs the migrations first
railway up --service worker --detach   # after api, when the release has migrations
```

## Releasing

A release is a `v<major>.<minor>.<patch>` tag on `main`. Self-hosted installs and the Railway template run `latest`,
which only a release moves; `edge` follows every merge.

1. Move the `Unreleased` entries in `CHANGELOG.md` under the new version and date, with upgrade notes for any setting
   that was added, renamed or changed its default, and set `apps/desktop/package.json`'s version to the same number.
   Merge that.
2. `gh release create v1.2.3 --target main --title v1.2.3 --notes-file <that version's section>`.
3. The `images` workflow publishes `v1.2.3` and `latest` for both images, and the `desktop` workflow attaches the
   desktop installers to the release (`apps/desktop/README.md`, Installers); check both finished before announcing. A
   job GitHub never gives a runner ends cancelled ("not acquired by Runner of type hosted"): `gh run rerun <id>
   --failed` runs it again, and the release job attaches the installers once every build has passed.

## Deploying

1. Set up the project and every setting.
2. Deploy `api`, then `worker` (as staging above, against the production project). When `CHANGELOG.md` says to stop
   both first, remove both services' running deployments before that: Railway overlaps the old and the new one.
3. Check that the app signs in, that `/readyz` answers, and that a bot's mail is delivered.
