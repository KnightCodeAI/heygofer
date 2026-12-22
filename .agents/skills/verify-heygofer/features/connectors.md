# Connectors

The Connect apps catalog lists the apps a user's bots can use. A user searches it, connects an app with a usage note
the bots follow, and then sets what the bots may do with it.

## Sub-features

- `connectors-catalog` lists apps by category, with recommended ones first and a count of the user's apps.
- `connectors-search` filters the catalog by name.
- `connectors-connect` connects an app with an optional usage note, after which it shows Disconnect and its
  permissions (Reads, Writes).
- `connectors-client-id` asks for a client ID, with the callback address to register, when a server the user added
  registers no apps by itself.
- `connectors-still-allowed` says, after Disconnect or Remove server, when the service may still allow HeyGofer and
  where to end that.

## How to get to it (user POV)

- "Connect apps" at the foot of the sidebar.
- "Connect an app" in the Get started list.
- The address `connectors`, or `connectors/sentry` for one app.

## Driving it with drive.ts

Preconditions:

- Baseline from `README.md`.

- **Open.** `node .agents/skills/verify-heygofer/scripts/drive.ts goto connectors`. `dialog "Connect apps"` shows `button "Your apps"` reading "6 connected · 1 needs
  attention", and `searchbox "Search apps"`.
- **Search.** `node .agents/skills/verify-heygofer/scripts/drive.ts fill --role searchbox --name "Search apps" --value sentry`.
- **Choose.** `node .agents/skills/verify-heygofer/scripts/drive.ts click --role button --name "Connect Sentry"`. `heading "Sentry"` shows with `textbox "Usage note"`.
- **Note and connect.** `node .agents/skills/verify-heygofer/scripts/drive.ts fill --role textbox --name "Usage note" --value "Read issues only; never resolve them."`,
  then `node .agents/skills/verify-heygofer/scripts/drive.ts click --role button --name "Connect Sentry"`. `button "Your apps"` reads "7 connected", `button
  "Disconnect"` shows, and the permissions list has `combobox "Reads"` and `combobox "Writes"`.
- **Client ID.** Add your own server with the address `https://no-registration.example/mcp` and Sign-in set to OAuth (the
  fake backend refuses to register on hosts that start with `no-registration.`), then click `button "Connect <name>"`.
  An `alert` says to add a client ID, above the callback address and `textbox "Client ID"`. Fill it and connect again:
  `button "Disconnect"` shows.
- **Still allowed.** Click `button "Disconnect"` on that server. `dialog "Disconnected here only"` says to
  remove its access in that service's settings, until you click `button "Got it"` (the fake backend's OAuth servers
  never confirm). `button "Remove server"` ends the same way, with "Removed here only".
- **Proof.** `node .agents/skills/verify-heygofer/scripts/drive.ts snapshot --out .verify/evidence/connectors/connected.aria.txt` and
  `node .agents/skills/verify-heygofer/scripts/drive.ts screenshot .verify/evidence/connectors/connected.png`.

## Gotchas

- On the fake backend an app connects at once; apps that sign in through their own page open no window here.
