# HeyGofer desktop

The HeyGofer desktop app: its own app, separate from the KnightCode desktop app. One window on the HeyGofer UI
(`@heygofer/ui`), signed in through the system browser.

    bun run build        # dist/: main.cjs, preload.cjs, renderer/
    bun run start        # the built app against bots.knightcode.dev
    bun run dev:fake     # build, then run on the in-memory backend (no sign-in, no network)
    node --experimental-strip-types scripts/start.ts --origin https://railway-staging.bots.knightcode.dev
    bun run e2e          # Playwright drives the built app (build first)

## How it fits together

- `src/main/index.ts` — the main process. The renderer is served from `app://desktop`, the origin the API answers
  with CORS (`DESKTOP_ORIGIN` on the server). The window is sandboxed (context isolation, no Node), stays on that
  origin and opens web links in the browser. One instance at a time.
- Sign-in: the browser opens `<origin>/auth/desktop`, and the server sends the app back a one-time code on a
  `heygofer://signin` link, the app's own scheme (the KnightCode coding app keeps `knightcode://`). The app trades the
  code for a session kept with the OS keychain (`src/main/session.ts`, `desktop-bots.ts`). The file names the server the
  session is for. A session for another server is never sent, and its file is removed.
- `src/shared/host-protocol.ts` — the only calls the renderer can make into the main process (status, sign-in and
  out, short-lived tickets, provider sign-in, "Let bots use this computer"). The preload exposes just these, and
  `src/main/host.ts` checks every method and parameter again, answering only the app's own window.
- `src/main/computer-link.ts`, `egress-proxy.ts`, `connect.ts` — "Let bots use this computer" (asked in native
  dialogs) and provider sign-ins, unchanged from when they ran in the KnightCode desktop app.
- `src/main/screen/` — the screen for my_screen and my_screen_act: the picture (Electron's screen capture), the
  check against kept-out apps before every step, and each system's clicks, keys and accessibility tree (PowerShell
  on Windows, `osascript` on macOS, `xdotool` and AT-SPI on Linux under X11). On a Mac it asks for Screen Recording
  and Accessibility, saying why.
- `src/renderer/` — mounts `BotsApp` on the real backend with tickets from the main process, or the in-memory fake
  when the main process runs with `HEYGOFER_FAKE=1`.

Settings: `HEYGOFER_ORIGIN` (the server), `BOTS_DESKTOP_USER_DATA` (another profile folder),
`BOTS_DESKTOP_DEV_URL` (a Vite dev server for the renderer, fake backend only).

How HeyGofer ran as a tab inside the KnightCode desktop app (its renderer files, end-to-end test and full patch) is in
this repository's history: `git log --diff-filter=D -- apps/desktop/reference` finds the commit that removed it.

## Installers

`bun run make` builds the app and makes this platform's installers in `out/make/` with Electron Forge
(`forge.config.ts`): a Squirrel `Setup.exe` on Windows (installs per user, adds Start menu and desktop shortcuts), a zip
of the ad hoc signed app on macOS, and a `.deb` and a zip on Linux. The icons come from `apps/web/public`
(`scripts/icons.ts`). Fuses turn off running as Node, `NODE_OPTIONS` and the inspector, and load the app only from its
checked asar.

The `desktop` workflow makes them for Windows x64, macOS arm64 and x64, and Linux x64 when a release is published,
starts each (but macOS x64) on the in-memory backend until its window loads, and attaches them to the release with
`SHA256SUMS`. `apps/desktop/package.json`'s version must match the release tag.

They are unsigned: Windows SmartScreen warns on first run ("More info", then "Run anyway"), and macOS opens the app
only after right-click, Open (or `xattr -dr com.apple.quarantine "HeyGofer.app"`).

## Updates

On Windows the installed app checks `https://github.com/KnightCodeAI/heygofer/releases/latest/download` 30 seconds
after it starts and every six hours, and Account, Check for Updates… checks at once (`src/main/updates.ts`). Squirrel
reads the release's `RELEASES` file, downloads the newer `.nupkg` in the background, and the app offers to restart;
otherwise the next start runs the new version. `HEYGOFER_UPDATE_URL` points it at another feed (a folder served over
HTTP with `RELEASES` and the `.nupkg`, as `bun run make` leaves them in `out/make/squirrel.windows/x64`). macOS updates
need the app signed with a Developer ID, and Linux has no updater, so there the app is updated by downloading the new
release.

## Server

The app talks to `https://bots.knightcode.dev` until Account, Change server… names another: an `https://` address
(or `http://localhost`) where `/healthz` answers. It signs out, saves the address in the profile folder (`server`)
and restarts on it; "Use bots.knightcode.dev" goes back. `HEYGOFER_ORIGIN` overrides the saved choice and turns the
menu item off. The server's `DESKTOP_ORIGIN` stays `app://desktop`.

## Not done yet

Code signing (a Windows certificate, an Apple Developer ID and notarization), and with it automatic updates on macOS.
