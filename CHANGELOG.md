# Changelog

What each release changed, for the people who run it. Releases are tagged `v<version>` on GitHub and published as
`ghcr.io/knightcodeai/bots:v<version>`; `docs/DEPLOYING.md` says how one is made. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- `ENCRYPTION_KEY` can be changed, with the old one as `PREVIOUS_ENCRYPTION_KEY`: `infra/README.md`, "Change the
  encryption key".
- Bots' computers show Chinese, Japanese and Korean text. Before, pages and pictures had empty boxes in its place.

### Changed

- The server does not start when `ENCRYPTION_KEY` opens none of the newest accounts' keys. Before, it ran, and every
  stored secret and file failed to open. If yours was changed at some time, set the key from before as
  `PREVIOUS_ENCRYPTION_KEY`.

- The desktop app signs out, from Account > Sign out or Settings, and ends its session on the server when it does. A
  server older than this release ignores that and keeps the session: end it there under Signed-in devices.
- If you take payments with Stripe: a top-up paid by bank debit is credited when the money arrives. Add the event
  `checkout.session.async_payment_succeeded` to your Stripe webhook; `docs/DEPLOYING.md` lists all it needs. What
  someone pays after their account closed is refunded.
- "Let bots use this computer" in the desktop app belongs to the account that turned it on. After the update it is off
  until you turn it on again.

- Stop `api` and `worker` before you upgrade, and start both on this release: a bot's chats now each get an answer of
  their own, and an older process does not know which waiting messages came from somebody else, so it could act on a
  stranger's as if it were yours.
  - Installed with `install.sh`: the new script stops them itself, but the one that 0.1.1 left on your server does not.
    Upgrade this once with the new one, from the folder that holds `heygofer`; it keeps your `.env`:
    `curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh`
  - In a panel, stop both services. On Railway, remove both services' running deployments, and deploy when they have
    stopped. On Kubernetes, scale both to 0 and wait until the old pods are gone before you apply; `infra/README.md` has
    the commands.
  - To go back to an older release, stop both, run
    `DELETE FROM bot_inputs WHERE input LIKE '%"outside":"%'` as the database's owner, and start both on the older one.
    This drops what no bot has read yet and does not come from the owner: messages from other people and other bots,
    forwarded messages, and what a routine or automatic preparation hands to the chat.
  - A card that waits for your answer during the upgrade counts as asked by somebody else, because the older release did
    not store who asked. After your answer the bot may ask you once more, for example before it uses its computer.

### Security

- The API closes a socket connection that does not sign in within 15 seconds, or whose first message is not a
  sign-in, and one that says nothing for two minutes. A bot screen that is closed while it opens lets the computer
  sleep again at once. Before, such connections stayed open, and the screen kept the computer awake for 15 minutes.
  The web app, the desktop app and its link to the computer reconnect as before.
- Signing a device out, or deleting the account, also ends what that sign-in has open, within about 30 seconds: chats,
  bot screens, calls and the desktop app's link. Before, these went on until the tab or the app was closed. A bot
  screen that is open during the upgrade says that its access expired: open it again.
- An app connected through Composio counts only when the sign-in is finished in a browser signed in to the account that
  started it. Before, whoever opened a connect link connected their own app to the sender's account. Stop the
  worker before you upgrade, or deploy it right after the API: until then, an older worker can use a sign-in that nobody
  approved. Sign-ins that are open during the upgrade, and apps that already ask to be reconnected, have to be connected
  again. Remove a second account that comes back for an app you disconnected just before the upgrade.
- A Google or GitHub sign-in can be finished only by the browser that started it, and its code is taken once, from the
  first browser that brings it. Before, whoever read an unused callback address, in a proxy's log for example, could be
  signed in as that person. Sign-ins that are open during the upgrade have to be started again. In your GitHub OAuth
  app's settings, turn wildcard matching of the callback address off if it is on, and at GitHub and Google remove any
  callback address other than your server's.
- `install.sh` left the `.env` with all its secrets readable by every user of the server when a later run added the Web
  Push keys: after `--prepare-only`, and on servers that went from 0.1.0 to 0.1.1. On those servers run
  `chmod 600 heygofer/compose/.env` once. It does no harm on the others.
- With Docker computers, a reboot removed the firewall that keeps bots' computers away from your server and network, and
  nothing said so. Run `sh heygofer/install.sh --docker-computers` once after this upgrade: systemd then sets it
  whenever Docker starts. Without systemd, run `sudo sh heygofer/computer-firewall.sh` after each reboot;
  `infra/README.md`, "Computers".

### Fixed

- `heygofer/install.sh` runs by its own name. The script that 0.1.1 left there answers "Permission denied", and with
  `sh` in front it still upgrades the old way. From the folder that holds `heygofer`, upgrade this once with the new
  script, which keeps your `.env`:
  `curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh`
- The first install finishes on systems where `sh` is bash, such as Fedora, RHEL and Amazon Linux. Before, the script
  stopped after it made the Web Push keys, without an error, and the server was not started.
- `install.sh --docker-computers` turns Docker computers on for a server that was installed without them. Before, it
  started everything they need and left `COMPUTER_PROVIDER=e2b` in the `.env`, so bots still had no computer.
- Docker computers start on Docker 29 and newer, which is also what Ubuntu installs today. Before, each start failed
  with "client version 1.43 is too old".
- With Docker computers, an upgrade no longer cuts bots off from a computer that is awake. Before, a bot waited two
  minutes for it and was told that the computer is unavailable.
- `install.sh` runs nothing when its download breaks off, changes no setting when the disk is full, and works in a
  folder with a space in its name and with settings in quotes. If `curl … | sh` ever stopped half-way, run it once more.

## [0.1.1] - 2026-12-18

A security release for servers. Upgrade now: run `heygofer/install.sh` again, or pull the new image and recreate the
containers (a plain restart keeps the old image). `/healthz` then answers `"version":"v0.1.1"`.

### Security

- The server image runs Node.js 26.15.1, which fixes CVE-2026-143945 (critical): malformed JSON sent to a server on
  Node.js 26 before 26.15.1, which 0.1.0 ships, could crash it or, under some conditions, run code on it. No sign-in is
  needed, and upgrading is the only fix. The desktop app is not a server, but its Electron has the same flaw in its
  JavaScript engine; a later release updates it once Electron publishes the fix.
- Fetches for connectors and sites refuse IPv6 addresses that lead to a private network, such as NAT64 and 6to4 ones.

### Added

- The desktop app can use any HeyGofer server: Account > Change server..., checked before it switches.
- The Windows desktop app updates itself from the latest release (Account > Check for Updates...). 0.1.0 has no
  updater, so install 0.1.1 by hand once. macOS and Linux updates wait for signed builds.
- `infra/compose/docker-compose.standalone.yml` for server panels (Coolify, Dokploy, Portainer and the like): one
  file, secrets made on first start, any of them overridable from the panel.
- `infra/cloud-init/user-data.yaml` for a new server with no SSH: it installs HeyGofer and Caddy on first boot.
- `infra/kubernetes`, a kustomize example for a cluster.
- Computers on E2B work with your own E2B key, in every setup: the worker builds the release's computer template
  (`heygofer-computer-<version>`) in your E2B team in the background when it is missing, and again for each new
  version. Setting `E2B_TEMPLATE` starts computers from your own template and builds nothing.
- `install.sh` and the panel Compose file make a Web Push key pair, so notifications work with no setup. Push names the
  owner as its contact unless `VAPID_SUBJECT` is set.
- `infra/slack-app.yml`, a Slack app manifest, and setup steps for every chat app, email and the GitHub App in
  `infra/README.md`.
- Charts with Hindi and other Devanagari text are drawn as pictures in chat apps, where they were sent as plain text.

### Changed

- `MAIL_DOMAIN` has no default. Left empty, bots have no email address, where they showed one on `bots.knightcode.dev`
  that never reached your server.
- Settings shows Telegram and Slack as chat apps only when the server has their keys.
- Help center and What's new open heygofer.app.
- A new logo and app icon.

### Fixed

- A message from a chat app gets the backup model's answer, or a short note when no model could answer, instead of
  silence.
- The desktop app opens the browser to add a passkey and to export an account; a passkey cannot be used in its own
  window.
- A bot's browser program that stops early reports the page steps that were still running, so the bot does not repeat
  them.
- Routine runs: a routine that waited behind a long job no longer hides that job's answer, "Its instruction" shows only
  the routine's own words, and a deleted routine's runs no longer offer to open its conversation.

### Self-host upgrade notes

- From 0.1.0, run `install.sh` twice: the first run upgrades the server, and the second makes the Web Push keys, which
  the 0.1.0 installer does not know about.
- Routine runs from 0.1.0 lose their run row: their answers stay in the bot's chat as ordinary messages and no longer
  show in the routine's own conversation. New runs are not affected.
- A server that sends mail must set `MAIL_DOMAIN`: it stops at start if mail credentials are set without it.
- An install pinned to a release sets `BOTS_IMAGE=ghcr.io/knightcodeai/bots:v0.1.1` in its `.env` before running
  `install.sh` again. On Kubernetes, set `newTag: v0.1.1`.
- The Railway template follows `latest`: redeploy `api`, then `worker`, to take this release.

## [0.1.0] - 2026-12-15

The first release.

### Added

- Bots with their own chat, memory, files, skills and a computer with a browser, from a blank start, a template or an
  assistant you import.
- Group chats of 2 to 10 bots with a lead.
- Routines on a schedule, an email, a webhook or an app event, with a standing grant of what each may do on its own.
- Approvals: Never ask, Auto (a reviewer model) or Ask, with Always allow, Always ask and Block lists.
- Connected apps: the makers' MCP servers, a catalog of other apps, and your own MCP servers, OpenAPI and GraphQL APIs.
- Chat apps: Telegram, Slack, Discord, WhatsApp, Microsoft Teams, Google Chat and iMessage, and an email address per bot.
- Pages: documents and live dashboards bots build.
- Nudges: bots prepare work from your apps and message you when something needs you.
- The vault for API keys, logins (with two-step codes) and shell variables, which bots use without seeing them.
- Voice: dictation, calls, and live calls with your own OpenAI key.
- The desktop app: local models, bots on your own computer and screen, and home connection routing. Installers for
  Windows, macOS and Linux are attached to each release, unsigned for now.
- API keys, an MCP server at `/v1/mcp` and an HTTP API for other agents and scripts.
- Self-hosting: one install command, every server setting in one `.env`, Docker or E2B computers, a Railway template.
- The product is HeyGofer, with a new icon, and the code is open source under the GNU AGPL, version 3. The repository
  is `KnightCodeAI/heygofer`; the old address redirects.

### Self-host upgrade notes

- `latest` now follows releases; `edge` follows `main`. An install made before this release that should keep taking
  every merge sets `BOTS_IMAGE=ghcr.io/knightcodeai/bots:edge` in its `.env`.
- The compose project and install folder are now `heygofer`. An install made before this release, in
  `./knightcode-bots`, keeps its database and files by adding `COMPOSE_PROJECT_NAME=knightcode-bots` to its `.env`
  before running `install.sh` again; without it, compose starts new, empty volumes.
- The desktop app is now HeyGofer, with the sign-in link `heygofer://`. An earlier "KnightCode Bots" app is a separate
  install: uninstall it, then sign in again in HeyGofer.
