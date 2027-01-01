# HeyGofer on Railway: the personal template

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/heygofer)

A personal instance: sign-ups are closed to everyone but the owner's address, nothing sleeps, and each service runs one
replica to start. Computers run on E2B (Railway has no Docker socket for the supervisor).

The button deploys the template `YXemcf` (its marketplace page is `/deploy/heygofer`, published 2026-12-16), named
HeyGofer, generated from the Railway project `heygofer-template` (made with the CLI on 2026-12-14 to the layout below).
Railway's GitHub builds do not fetch the engine submodule, so `api` and `worker` run the published image
`ghcr.io/knightcodeai/bots:latest` (`.github/workflows/images.yml`) rather than building the repository; each deploy of
the template takes the newest release (`CHANGELOG.md`).

## Services

| Service | Source | Settings |
|---|---|---|
| `Postgres` | Railway's PostgreSQL | none |
| `Bucket` | a Railway bucket | none |
| `api` | image `ghcr.io/knightcodeai/bots:latest` | Variables below; start `node apps/api/dist/main.js`; pre-deploy `node infra/dist/migrate.js`; healthcheck `/readyz`; public domain; serverless off; 1 replica |
| `worker` | image `ghcr.io/knightcodeai/bots:latest` | every variable `${{api.NAME}}`, except `PORT` and `BOTS_WEB_ROOT`; start `node apps/worker/dist/main.js`; no public domain; serverless off; 1 replica |

Migrate runs before each `api` deploy, and only there: it creates the runtime login, which two at once could race on. The
`worker` waits until the migrations of its own release are done, so both can be deployed at once.

## Variables

All on `api`. Railway resolves another service's variables (`${{Postgres.PGHOST}}`, `${{Bucket.ENDPOINT}}`) only in a
service's own variables, not in shared ones, and a generated template keeps references but drops plain values and
shared variables. So `api` holds every value and `worker` only references `api`.

| Variable | Value |
|---|---|
| `APP_ORIGIN` | `https://${{RAILWAY_PUBLIC_DOMAIN}}`, or the owner's own domain |
| `SIGNUPS` | `closed` |
| `OWNER_EMAIL` | asked when deploying |
| `SESSION_SECRET` | `${{secret(64, "abcdef0123456789")}}` |
| `ENCRYPTION_KEY` | `${{secret(43, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/")}}=` (32 bytes, base64) |
| `PREVIOUS_ENCRYPTION_KEY` | not in the template; only while the key is changed (`infra/README.md`, "Change the encryption key") |
| `BOTS_DB_RUNTIME_PASSWORD` | `${{secret(48, "abcdef0123456789")}}` |
| `DATABASE_URL` | `postgresql://bots_runtime:${{BOTS_DB_RUNTIME_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` |
| `DATABASE_MIGRATION_URL` | `${{Postgres.DATABASE_URL}}` |
| `S3_ENDPOINT` | `${{Bucket.ENDPOINT}}` |
| `S3_REGION` | `${{Bucket.REGION}}` |
| `S3_BUCKET` | `${{Bucket.BUCKET}}` |
| `S3_ACCESS_KEY_ID` | `${{Bucket.ACCESS_KEY_ID}}` |
| `S3_SECRET_ACCESS_KEY` | `${{Bucket.SECRET_ACCESS_KEY}}` |
| `S3_PATH_STYLE` | `false` (a bucket made before Railway's virtual-hosted default says otherwise on its Credentials tab) |
| `COMPUTER_PROVIDER` | `e2b` |
| `E2B_API_KEY` | asked when deploying, optional |
| `PORT` | `8080` |
| `BOTS_WEB_ROOT` | `/app/apps/web/dist` |

`secret()` is evaluated once when a variable is set in a project, so a project holds generated values; the template
editor is where the `secret()` lines and the other plain values above are entered, since generating drops them.

## Changing the template

Change the project `heygofer-template`, then `railway templates create --project heygofer-template` makes a new draft.
In its editor (the Raw Editor's JSON tab takes them all at once):

- Settings: name `HeyGofer`, a description of 75 characters or fewer.
- `api`: the plain values above (the three `secret()` lines, `SIGNUPS`, `S3_PATH_STYLE`, `COMPUTER_PROVIDER`, `PORT`,
  `BOTS_WEB_ROOT`); `OWNER_EMAIL` stays empty and required, with a description; `E2B_API_KEY` empty and optional.
- `Postgres`: generating drops its plain values too: `PGDATA=/var/lib/postgresql/data/pgdata`, `PGPORT=5432`,
  `POSTGRES_DB=railway`, `POSTGRES_USER=postgres`, `SSL_CERT_DAYS=820`, `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=60`.

Apply, publish, and replace the template code in the button above.

Sign-in needs nothing more: without mail set up, the owner enters their address on the sign-in page and reads the code
from the `api` service's Deploy Logs (the line starting "No mail service is set up"). To sign in with GitHub or Google
instead, set an OAuth app: `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, with only the callback
`<APP_ORIGIN>/auth/github/callback` and wildcard matching off; or `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, with
only `<APP_ORIGIN>/auth/google/callback`. To mail the codes, set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN`
and `MAIL_DOMAIN`. Every other setting is optional and described in `infra/compose/.env.example`.

## Backups

Railway backs up the PostgreSQL volume from the database's Backups tab. Bucket contents are not covered by it; copy them
with any S3 tool (`rclone sync`, `aws s3 sync`) against the bucket's credentials. Keep `ENCRYPTION_KEY` somewhere other
than Railway: without it no file or secret in a restored database can be read. To change it, see "Change the encryption
key" in `infra/README.md`.
