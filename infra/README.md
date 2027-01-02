# Running HeyGofer yourself

One Linux server with Docker runs everything: Postgres, an S3-compatible bucket (SeaweedFS), `migrate`, `api` and
`worker` from one image, and with Docker computers the `supervisor`. Railway is in `railway/README.md`.

## Install

On the server, with Docker installed and about 10 GB of free disk (the server image takes 3 GB, the image of a bot's
computer another 3 GB, and an upgrade needs room for the new one beside the old one):

```sh
curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh -s -- \
  --origin https://bots.example.com --owner you@example.com
```

It needs no clone: it fetches the compose files of the newest release into `./heygofer` (or `$BOTS_DIR`),
writes `heygofer/compose/.env` with random secrets, pulls the published images (`ghcr.io/knightcodeai/bots`, for
amd64 and arm64) and starts the stack. Sign-ups are closed: only the owner's address can make an account. Copy
`ENCRYPTION_KEY` from the `.env` somewhere other than this server. To change settings before the first start, add
`--prepare-only`: it writes the `.env` and stops; edit it, then run `sh heygofer/install.sh`.

Images and their tags:

| Tag | What it runs |
| --- | --- |
| `latest` (the default) | The newest release; `CHANGELOG.md` says what each one changed |
| `v0.1.1` | That release, and nothing newer |
| `edge` | `main`, rebuilt on every merge: newest, least tested |
| `<commit>` | One build of `main` |

To upgrade, run `sh heygofer/install.sh` again: it keeps the `.env`, fetches the compose files of the release the
image runs, pulls the image, stops the old `api` and `worker` and starts the new ones, so two releases never work on
the same bots. Read the release's upgrade notes in `CHANGELOG.md` first. To stay on one release, set
`BOTS_IMAGE=ghcr.io/knightcodeai/bots:v0.1.1` in the `.env` (and `BOTS_COMPUTER_IMAGE` likewise with Docker computers).
`curl 127.0.0.1:8080/healthz` names the release that runs.

From a clone, run `infra/install.sh` with the same options; it keeps its files in `infra/compose`. `--build` builds the
images from the clone instead of pulling them, as it also does when the pull fails.

The commands on this page run in the folder that holds `heygofer`, and start with `$compose`. Set it once in each
shell (`sh` or `bash`):

```sh
compose="docker compose -f heygofer/compose/docker-compose.yml --env-file heygofer/compose/.env"
```

From a clone, stand at its root and write `infra/compose` in place of `heygofer/compose`, and `infra/install.sh` in
place of `heygofer/install.sh`.

Every server setting lives in that `.env`, never in the app. `compose/.env.example` lists them all by area (the
site, database, storage, computers, email, chat apps, connectors, search, notifications, billing), each with a note;
an area that can use more than one service has a `*_PROVIDER` switch. Leave a setting empty and its feature is off.
After changing one, run `install.sh` again. It names any setting in the `.env` that no service receives, such as a
misspelled one.

The owner signs in with no further setup: open the site, enter the owner's address, and press "Get a code". With no
mail service set up, the code goes to the API's log instead of an inbox:

```sh
$compose logs api | grep "sign-in code"
```

Once in, add a passkey under Settings, General to skip the code next time. Other ways in, set in the `.env`:

- GitHub: an OAuth app with the callback `<APP_ORIGIN>/auth/github/callback` and wildcard matching off, as
  `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. Google likewise (`GOOGLE_*`, callback `/auth/google/callback`). The
  sign-in page shows only the ones that are set.
- Email codes by mail: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_EMAIL_API_TOKEN` (an account token scoped to Email
  Sending), with `MAIL_DOMAIN` a domain on that account.

`api` listens on `127.0.0.1:8080`. Put a TLS proxy in front of it; with Caddy, `/etc/caddy/Caddyfile`:

```
bots.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

MCP App panels are served from a second name, `sandbox-bots.example.com` by default (`SANDBOX_ORIGIN`): give it a DNS
record and the same `reverse_proxy` block.

## From a server panel

Panels that deploy a Compose file from a URL (Coolify, Dokploy, Hostinger's Docker Manager and the like) need no shell,
installer or `.env`. Give them:

```
https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/compose/docker-compose.standalone.yml
```

It runs the same services as the installer's Compose file. On first start its `secrets` service generates every secret
the installer would into the `secrets` volume, and each service reads them from there; later starts keep them. Set
these in the panel:

- `APP_ORIGIN`: the `https://` address people open. `OWNER_EMAIL`: the address that signs in (sign-ups stay closed).
- `BOTS_API_BIND`: the API listens on `127.0.0.1:8080`, so nothing is public until you choose. When the panel's own
  proxy reaches the `api` service on port 8080 over Docker's network, leave it; to publish the port on the server,
  set `0.0.0.0` and put TLS in front.
- Any other setting from `compose/.env.example`, the same names as in a `.env`.

A value set in the panel wins over the generated one, so set a secret before the first start or never: a changed
database password or `ENCRYPTION_KEY` breaks an existing install (to change the key, see "Change the encryption key").
Back up the `secrets` volume with the database and the bucket; without its `ENCRYPTION_KEY` (or the panel's, if you set
one there) nothing stored can be read.
The sign-in code without a mail service is in the `api` service's log, as in Install.

For Docker computers (see Computers), set `COMPUTER_PROVIDER=docker` and `COMPOSE_PROFILES=docker-computers` in the
panel; the second starts the `supervisor`, if the panel hands it to Compose. No panel sets the firewall that keeps bots'
computers away from the server and your network, so do that in the server's shell before the first bot opens its
computer, and after each reboot:
`curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/computer-firewall.sh | sudo sh`

## Kubernetes

[`kubernetes/`](kubernetes) is an example to start from, not a chart: the `api` (which runs the migrations first, as
an init container) and the `worker` from the published image pinned to a release, a Service and an Ingress for the app's
name and its `sandbox-` name. Bring a Postgres and an S3-compatible bucket from outside the cluster, and E2B for the
computers (Docker computers need the Docker socket, which a cluster does not give).

1. In `kubernetes/settings.env`, set `APP_ORIGIN`, `OWNER_EMAIL` and the bucket; any other setting from
   `compose/.env.example` goes there too, under the same name.
2. `cp kubernetes/secrets.env.example kubernetes/secrets.env` (git-ignored) and fill it in: the two database URLs (the
   owner login migrates and creates the runtime login named in `DATABASE_URL`), `SESSION_SECRET` (`openssl rand -hex
   32`), `ENCRYPTION_KEY` (`openssl rand -base64 32`), the bucket's secret and `E2B_API_KEY`.
3. In `kubernetes/ingress.yaml`, replace both host names (the TLS annotation assumes cert-manager), then
   `kubectl apply -k infra/kubernetes`. To upgrade, change `newTag` in `kubernetes/kustomization.yaml` and apply again;
   when the release's notes say to stop the old server first, run these two before that. The second waits until the old
   pods are gone, which takes up to a minute:

   ```sh
   kubectl -n heygofer scale deployment/api deployment/worker --replicas=0
   kubectl -n heygofer wait --for=delete pod -l app.kubernetes.io/name=heygofer --timeout=120s
   ```

Keep one `api` replica: one API process holds the Discord gateway, and the Deployment recreates it rather than running
two during an upgrade.

## A new server with no SSH

Hosts such as DigitalOcean, Vultr, Hetzner, Linode and Hostinger take a cloud-init "user data" script when you create a
server. Create an Ubuntu 24.04 server, set `DOMAIN` and `OWNER` in
[`cloud-init/user-data.yaml`](cloud-init/user-data.yaml), and paste it into that field. On first boot it installs
Docker, Compose and Caddy, then runs [`setup-server.sh`](setup-server.sh): `install.sh` into `/opt/heygofer`, and a
Caddyfile serving `DOMAIN` and `sandbox-DOMAIN` over HTTPS. Point both names at the server first, or Caddy gets its
certificates once they do. `/var/log/cloud-init-output.log` shows progress. With `DOMAIN` empty, HeyGofer listens on
the server's `127.0.0.1:8080` only: `ssh -N -L 8080:127.0.0.1:8080 root@<server>`, then open `http://127.0.0.1:8080`.

`sh /root/heygofer-setup.sh --domain <name>` later adds or changes the domain (it sets `APP_ORIGIN` and restarts), and
`sh /opt/heygofer/install.sh` upgrades as usual. User data stays readable from the host's metadata service, so it holds
no secret: install.sh makes them on the server.

## Computers

Each account's bots share a computer: E2B's cloud by default, or a container on this server. Without either, bots
still chat, but anything that needs the computer (the browser, the terminal, their files) answers that it is not set
up.

E2B: make a key at [e2b.dev](https://e2b.dev/dashboard), set `E2B_API_KEY` in the `.env` and run `install.sh` again.
When the worker starts, it builds the computer template `heygofer-computer-<version>` in your E2B team from the
computer image of the release it runs, unless that template is already there. This takes a few minutes, in the
background; computers start once it is ready, and the worker's log says so. An upgrade builds the new version's
template the same way. It works the same in every setup here (Compose, the panel file, Railway, Kubernetes).

To start computers from a template of your own instead, set `E2B_TEMPLATE`: the server then builds nothing. To build
one by hand from a computer image (the release's, unless you name another):

```sh
$compose run --rm --no-deps api node infra/dist/e2b-template.js [image]
```

To run them on this server instead, install with `--docker-computers`, or on a server that already runs,
`sh heygofer/install.sh --docker-computers`; later upgrades remember it. It pulls the computer image
(`ghcr.io/knightcodeai/bots-computer`, amd64 only), starts the supervisor (the only service with the Docker socket) and
runs `computer-firewall.sh` as root. Each computer is a container on a network of its own; the firewall drops its new
connections to private and link-local addresses, to this host and to mail ports. If the firewall cannot be set, the
installer starts nothing and says why. Docker's default address pools hold about 30 networks; for more computers, widen
`default-address-pools` in `/etc/docker/daemon.json`.

A reboot removes the firewall's rules, while HeyGofer starts again by itself. So the installer also writes
`/etc/systemd/system/heygofer-firewall.service`, which sets the rules whenever Docker starts. It does that when Docker
computers are first set up and whenever you give `--docker-computers`; `--no-firewall-unit` leaves it out. To remove it:

```sh
sudo systemctl disable --now heygofer-firewall
sudo rm /etc/systemd/system/heygofer-firewall.service
sudo systemctl daemon-reload
```

Upgrades then leave it out too. Without it, or on a server without systemd, run
`sudo sh heygofer/computer-firewall.sh` after each reboot. Until then a bot's computer can reach this server's own
ports, other machines on your network and mail ports. The supervisor checks when a computer starts, and writes "The
computer firewall is not in place" to its log: `$compose logs supervisor`.

## What each feature needs

Most features work as soon as the owner signs in; each account adds its own AI provider keys or subscription sign-ins
in the app (Settings, AI providers). The rest need a setting in the `.env`, then `install.sh` again:

| Feature | What it needs |
| --- | --- |
| Chat on the web and in the desktop app, memory, skills, pages, group chats, approvals, the vault | Nothing more |
| Voice, routines on a schedule or a webhook, your own MCP servers and APIs | Nothing more |
| The bots' computers (browser, terminal, files) | `E2B_API_KEY`, or `--docker-computers` (Computers) |
| Notifications in browsers and the desktop app | Nothing: `install.sh` makes the key pair |
| The desktop app | Nothing: in the app, Account, Change server…, then your `APP_ORIGIN` |
| App panels (MCP Apps) | The `sandbox-` name (Install) |
| Sign-in with GitHub or Google | An OAuth app (Install) |
| Sign-in codes by mail, bots' email addresses, routines on an email | Cloudflare Email (Email) |
| Telegram, Slack, Discord, WhatsApp, Teams, Google Chat | That app's keys (Chat apps) |
| iMessage | Nothing on the server: each account connects its own Photon project in Settings, Chat apps |
| Repositories, and routines on GitHub events | A GitHub App (GitHub) |
| The connected apps catalog (Gmail, Linear, Notion and more) | `COMPOSIO_API_KEY` from composio.dev |
| Routines on those apps' events | `COMPOSIO_WEBHOOK_SECRET`, and the webhook `<APP_ORIGIN>/hooks/composio` |
| Web search | Nothing; `EXA_API_KEY` lifts the free rate limit |
| Billing | Off: a self-hosted server charges nothing |

Everything that another service calls (chat apps, GitHub, Composio, mail, iMessage and routine webhooks) reaches
`APP_ORIGIN`, so that address must be reachable from the internet over HTTPS.

## Email

Mail goes through Cloudflare Email, on a domain whose DNS is on your Cloudflare account. Without it, sign-in codes go
to the API's log and bots have no email address.

1. Sending: in the Cloudflare dashboard, enable Email Sending for the domain (it adds its own MX, SPF, DKIM and DMARC
   records), and make an account API token with Email Sending: Edit. Set `MAIL_DOMAIN` to the domain,
   `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_EMAIL_API_TOKEN`. Bots' addresses are then `<handle>+<bot>@MAIL_DOMAIN`.
2. Receiving: deploy the forwarding Worker in [`email-ingress`](email-ingress) to your account, pointing it at your
   server, then in Email Routing add a catch-all rule on the domain that sends to that Worker:

   ```sh
   cd infra/email-ingress
   npx wrangler secret put INBOUND_MAIL_SECRET   # the value of INBOUND_MAIL_SECRET in the .env
   npx wrangler deploy --var HOOK_URL:https://bots.example.com/hooks/email --var MAIL_DOMAIN:mail.example.com
   ```

   A catch-all rule exists only for a zone's apex, so receiving needs `MAIL_DOMAIN` to be a zone of its own (such as
   `example-bots.com`, not `mail.example.com`); on a subdomain only sending works.

## Chat apps

Each app is on once its settings are in the `.env` and `install.sh` has run; each account then links a chat from
Settings, Chat apps.

- Telegram: make a bot with [@BotFather](https://t.me/BotFather) and turn its privacy mode off (`/setprivacy`,
  Disable), or it never sees link codes or mentions in groups. Set `TELEGRAM_BOT_TOKEN`, choose a random
  `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`), then point the bot at the server:

  ```sh
  curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
    -d url=https://bots.example.com/hooks/telegram -d secret_token=<TELEGRAM_WEBHOOK_SECRET>
  ```

- Slack: create the app from the manifest [`slack-app.yml`](slack-app.yml) (its first lines say how), then set
  `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_SIGNING_SECRET`.
- Discord: at [discord.com/developers](https://discord.com/developers/applications) make an application; under Bot,
  turn on Message Content Intent and copy the token to `DISCORD_BOT_TOKEN`. It needs no webhook: one `api` process
  holds Discord's gateway.
- WhatsApp: a Meta app with the WhatsApp Cloud API and a phone number. Set `WHATSAPP_ACCESS_TOKEN` (a permanent system
  user token), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET` (the app's secret) and a `WHATSAPP_VERIFY_TOKEN` you
  choose; then set the webhook to `<APP_ORIGIN>/hooks/whatsapp` with that verify token and subscribe to `messages`.
- Microsoft Teams: an Azure Bot whose messaging endpoint is `<APP_ORIGIN>/hooks/teams`, with the Teams channel on. Set
  `TEAMS_APP_ID` and `TEAMS_APP_PASSWORD` (a client secret), and `TEAMS_TENANT_ID` for a single-tenant bot.
- Google Chat (Google Workspace only): a Google Cloud project with the Chat API, its app's connection set to the HTTP
  endpoint `<APP_ORIGIN>/hooks/googlechat`. Set `GOOGLE_CHAT_AUDIENCE` to the project number (for a Workspace add-on,
  the endpoint address, and `GOOGLE_CHAT_PROJECT_NUMBER` to the project number) and `GOOGLE_CHAT_SERVICE_ACCOUNT` to a
  service account's key file, the JSON on one line.

## GitHub

Bots work on repositories, and routines start on GitHub events, through a GitHub App you own. At GitHub, Settings,
Developer settings, GitHub Apps, New GitHub App:

- Webhook URL `<APP_ORIGIN>/hooks/github`, with a random secret (`GITHUB_APP_WEBHOOK_SECRET`).
- Repository permissions: Contents and Pull requests read and write; Issues and Checks read; Metadata read.
- Events: Pull request, Pull request review, Pull request review comment, Pull request review thread, Issue comment,
  Issues and Check suite.

Then set `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` (a private key it generates, the whole PEM). Accounts install it
on their repositories from Settings, GitHub; signing in with GitHub (Install) links the installations they already
have.

## Backup

Three things, all needed for a restore: the database, the bucket, and `heygofer/compose/.env` (its `ENCRYPTION_KEY`
wraps every account's key; the database and files are unreadable without it). With `$compose` as in Install:

```sh
$compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d bots -Fc' > bots-$(date +%F).dump
$compose stop storage
docker run --rm -v heygofer_storage-data:/data -v "$PWD":/backup alpine tar czf /backup/storage-$(date +%F).tgz -C /data .
$compose start storage
```

The database dump is consistent while HeyGofer runs. The bucket copy stops `storage` for a moment, so file reads and
computer saves fail meanwhile: run it at a quiet time.

## Change the encryption key

When your policy asks for a new `ENCRYPTION_KEY`, or someone else may have read it. Pick a quiet time and back up first.

1. Update to a release after v0.1.1; `/healthz` names the one that runs. An older one does not know
   `PREVIOUS_ENCRYPTION_KEY`. If you pinned a version, raise it: `BOTS_IMAGE`, or `newTag` in
   `kubernetes/kustomization.yaml`. In a panel, also take the current Compose file from the address in "From a server
   panel", since the older one does not pass the new setting on.
2. Make a key with `openssl rand -base64 32`. Keep a copy of it, and one of the key in use now, somewhere other than
   this server, and note which is which.
3. In the `.env`, the panel's variables or `kubernetes/secrets.env`, set `PREVIOUS_ENCRYPTION_KEY` to the value
   `ENCRYPTION_KEY` has now, and `ENCRYPTION_KEY` to the new key. In a panel where you never set one, the value it has
   now is in the `api` container: `grep ENCRYPTION_KEY /run/heygofer/secrets.sh`, between `:-` and `}`. Each name may be
   there only once: a `.env` made from the example already has an empty `PREVIOUS_ENCRYPTION_KEY=` line. On Railway, set
   both on `api` only, and `PREVIOUS_ENCRYPTION_KEY` to `${{api.PREVIOUS_ENCRYPTION_KEY}}` on `worker`; its
   `ENCRYPTION_KEY` already follows `api`.
4. Stop `api` and `worker`, then start them with the new settings: with the installer `$compose stop api worker`, then
   `install.sh`; on Kubernetes `kubectl apply -k infra/kubernetes`; on Railway or a panel, deploy the changed variables.
   A plain restart keeps the old ones. As they start, they wrap every account's own key again with the new one: all of
   them, or none if something goes wrong. Files and secrets are not touched, so it takes seconds.
5. Read the log of both. Each says `Encryption key 1a2b3c4d, before it 5e6f7a8b`, and how many account keys it moved.
   The first name must be the one of the new key in the copy you keep, and the second the one of the old key. For each
   copy run `read -rs k; printf %s "$k" | base64 -d | sha256sum | cut -c1-8; unset k` in bash, paste the copy and press
   Enter. On a Mac it is `shasum -a 256` in place of `sha256sum`, and before macOS 13 also `base64 -D` in place of
   `base64 -d`.
   - The first start of `api` or `worker` moved some keys: the settings are right. If your copies give the names the
     other way round, change their labels and nothing else.
   - No start you can read moved any: the log cannot tell which key is which. `ENCRYPTION_KEY` may still be the key from
     before, an earlier start may have moved the keys, or no account has a key yet. Do not swap the two settings. Make
     another new key and do steps 2 to 4 once more, with `PREVIOUS_ENCRYPTION_KEY` set to the value `ENCRYPTION_KEY` has
     in the settings, not to one of your copies. Go on to step 6 once the first name in the log is the one of the key
     you just made, even if again no start you can read moved any. If it is another name, look at the second one. When
     it is not the name of the value `PREVIOUS_ENCRYPTION_KEY` has in the settings, the service still runs with the
     settings from before: start both as in step 4 and read the log again. When it is, `ENCRYPTION_KEY` is not the key
     you just made: do this point again. Keep a copy of every key.
   - A copy gives neither name: it is not the key in the settings. Keep the value from the settings as your copy before
     you change anything.
   - There is no such line and no error: the settings did not reach the service.

   Later starts say "moved 0", once no old process is left.
6. When no process with the old settings is left, restart both until both say "moved 0". On Kubernetes, on Railway and
   in a panel an old one may run on for a minute. If no line says that accounts open with neither key, remove
   `PREVIOUS_ENCRYPTION_KEY`, on Railway from `api` and `worker`, and start them as in step 4. If a line does say so,
   an old process made an account with an earlier key. The line before it names the two keys just tried. Set
   `PREVIOUS_ENCRYPTION_KEY` to another key you kept, start both as in step 4, and do this step again, with each key you
   kept once. If none of them moves the account, its key is damaged or was made with a key you no longer have, and its
   files and secrets cannot be read. For a damaged one, a backup from before may still have it whole. The other accounts
   work, so remove `PREVIOUS_ENCRYPTION_KEY` as above. Keep your copy of the old key as long as you keep backups made
   with it.

A service that finds the wrong keys does not start, says why, and changes nothing. While an old process runs beside the
new ones it cannot read what they moved, and an account it makes still gets the old key; the restart in step 6 moves it.

Once a panel has its own `ENCRYPTION_KEY`, that one counts and the one in the `secrets` volume is out of date, so keep
it set and back it up too.

After a leak, this helps only against someone who had the key and never the database. Each account keeps its own key,
so someone who had both can read the bucket and later copies of the database as well. Then also replace the passwords
and API keys that people stored, at the services they belong to, and the other secrets of the server.

## Restore

With the release that made the backup or a newer one. This replaces everything the server holds, so first make sure that
you have all three parts of the backup.

If HeyGofer already ran on this server, remove it with its database, its files and its bots' computers. Otherwise the
database keeps its old password and refuses the one in the `.env` of the backup. Run this in the folder with the two
files of the backup, with `$compose` as in Install. It first reads both files to their end, and removes nothing when
one of them was cut off:

```sh
docker run --rm -i postgres:17 pg_restore -f /dev/null < bots-<date>.dump &&
  docker run --rm -v "$PWD":/backup alpine tar tzf /backup/storage-<date>.tgz > /dev/null &&
  echo "Both files are whole" &&
  $compose --profile docker-computers down -v &&
  docker ps -aq --filter label=dev.knightcode.bots.computer | xargs -r docker rm -f &&
  docker network ls -q --filter label=dev.knightcode.bots.computer | xargs -r docker network rm
```

`postgres:17` here and below is the Postgres of `docker-compose.yml`. When that file names a newer one, write its number
here too: an older `pg_restore` refuses the dump of a newer Postgres.

Put the `.env` of the backup in place, then let the installer fetch the rest (from a clone, only copy the `.env`):

```sh
mkdir -p heygofer/compose && cp <backup>/.env heygofer/compose/.env && chmod 600 heygofer/compose/.env
curl -fsSL https://raw.githubusercontent.com/KnightCodeAI/heygofer/main/infra/install.sh | sh -s -- --prepare-only
```

For a dump from before a change of `ENCRYPTION_KEY`, also set `PREVIOUS_ENCRYPTION_KEY` to the key of that time, and
remove it afterwards as in step 6 there. Then, with the two files of the backup in this folder. The block reads both
files again, as they may be other copies, and `stop` keeps HeyGofer from working on a database that is half restored.
It stops at the first step that fails. Put that right and begin again with the block that removes HeyGofer above:

```sh
docker run --rm -i postgres:17 pg_restore -f /dev/null < bots-<date>.dump &&
  docker run --rm -v "$PWD":/backup alpine tar tzf /backup/storage-<date>.tgz > /dev/null &&
  $compose stop api worker &&
  $compose up -d postgres storage &&
  $compose run --rm migrate &&
  $compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" --force bots && createdb -U "$POSTGRES_USER" bots' &&
  $compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d bots --no-owner' < bots-<date>.dump &&
  $compose stop storage &&
  docker run --rm -v heygofer_storage-data:/data -v "$PWD":/backup alpine sh -c \
    'find /data -mindepth 1 -delete && tar xzf /backup/storage-<date>.tgz -C /data' &&
  sh heygofer/install.sh
```

`migrate` runs first so the runtime login exists for the dump's grants. The dump then goes into an empty database: an
older one does not fit over the tables of a newer release. The last command starts everything, and `migrate` brings the
database to the release that runs. `storage` has filled its volume by then, so the volume is emptied before the backup
is unpacked: files of both mixed cannot be read.
