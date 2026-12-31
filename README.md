# HeyGofer

[![As seen on Open Source Alternatives](https://www.opensourcealternatives.to/badge-osa.svg)](https://www.opensourcealternatives.to)

AI teammates that work for you across your apps, each on its own computer, and ask before anything that matters.

Give each bot a job. It has its own chat, memory, skills, routines and a computer with a browser, and runs on the AI
provider accounts you connect. Use it hosted, or run it on your own server.

## Features

- Chat on the web, in the desktop app, or from Telegram, Slack, Discord, WhatsApp, Teams, Google Chat, iMessage and
  email
- Routines on a schedule, an email, a webhook or an app event
- Memory and skills, shared across bots when you choose
- A computer per account with a browser and terminal; take control to sign in, then hand it back
- Group chats where bots split the work
- Pages: documents and live dashboards
- Approvals: bots ask before they change anything, as strictly as you set
- Connected apps, your own MCP servers, and OpenAPI and GraphQL APIs
- A vault for keys and logins that bots use without ever seeing them
- Voice dictation and calls
- Any model: subscription sign-ins, API keys, or local models through the desktop app

<table>
<tr>
<td width="50%" valign="top">

### A bot for each job

Talk to it like a teammate. It answers in short messages, uses its apps and computer, and keeps working after you
close the app.

<img src="./docs/screenshots/chat.png" alt="A chat with the Reviewer bot about a pull request" width="100%">

</td>
<td width="50%" valign="top">

### Bots that work together

Put two to ten bots in a group and mention them. They answer in turn, and a bot with nothing to add stays quiet.

<img src="./docs/screenshots/group.png" alt="A group chat where two bots answer a launch question" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Routines and approvals

Routines run on their own within what you allowed; anything else becomes a card you answer.

<img src="./docs/screenshots/routines.png" alt="An approval card, a question card and a bot's routines" width="100%">

</td>
<td width="50%" valign="top">

### Pages

Bots build reports and dashboards that refresh from their routines without spending tokens.

<img src="./docs/screenshots/pages.png" alt="A weekly report page with a chart and a table" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Connected apps

Gmail, GitHub, Linear, Notion and many more, plus your own servers and APIs.

<img src="./docs/screenshots/connectors.png" alt="The Connect apps catalog" width="100%">

</td>
<td width="50%" valign="top">

### Help

Every bot can answer questions about the product from the help pages in [`docs/help`](./docs/help).

</td>
</tr>
</table>

## Run it yourself

On a Linux server with Docker:

```bash
curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh -s -- \
  --origin https://bots.example.com --owner you@example.com
```

It installs the newest release, writes every setting to one `.env` with random secrets, and starts Postgres, the
file store, the API and the worker. Add `--docker-computers` to run the bots' computers on the same server (they use
E2B otherwise), or `--prepare-only` to edit the `.env` before the first start. [`infra/README.md`](./infra/README.md)
covers the proxy, sign-in, upgrades, backups and restores; [`CHANGELOG.md`](./CHANGELOG.md) what each release changed.

Or on Railway: [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/heygofer)
([setup guide](./infra/railway/README.md)).

## Desktop app

Download it for Windows, macOS or Linux from the
[latest release](https://github.com/KnightCodeAI/heygofer/releases/latest). It adds local models, subscription
sign-ins, and bots that work on your own computer and screen. The installers are not signed yet: on Windows choose
"More info", then "Run anyway"; on macOS right-click the app and choose Open. To use your own server, choose Account,
Change server… in the app.

## Develop

```bash
git clone --recurse-submodules https://github.com/KnightCodeAI/heygofer.git
cd heygofer
bun install
bun run hydrate:model-data   # the model catalog is generated, not committed
bun run generate:db          # the Prisma client
bun run check-types
```

Already cloned without `--recurse-submodules`: `git submodule update --init`.

- `apps/web`, `apps/api`, `apps/worker`: the web app, the API and the worker.
- `apps/computer`: the bots' computer image.
- `apps/desktop`: the desktop app.
- `apps/evals`: evals.
- `packages/*`: core logic, adapters, ports, protocol, database, UI.
- `infra`: the server image, compose and Railway setup.
- `vendor/knightcode`: the KnightCode engine (`ai`, `chord`, `durable`, `env`, `mcp`, …), a submodule of the public
  `KnightCodeAI/knightcode` repository at a pinned commit. Engine changes are made there first, then the pin moves.

`AGENTS.md` has the development rules, `docs/DEPLOYING.md` how the hosted service is deployed and released.

## License

Copyright (c) 2026 Raghav Seth. HeyGofer is free software under the GNU Affero General Public License, version 3
(`LICENSE`): you may use, change and share it, and if you run a changed copy as a service for others, you must offer
them its source. The KnightCode engine in `vendor/knightcode` is a separate work under its own MIT license
(`vendor/knightcode/LICENSE`).
