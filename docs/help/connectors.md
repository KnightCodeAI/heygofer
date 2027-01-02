# Connected apps

Connect apps lists every app bots can use: the makers' own servers, HeyGofer
plugins and a long tail of other apps, as one catalog. Connections belong to
you; each bot chooses which of them it uses, and asks before using a new one.

- Connecting an app can add its skills (one checkbox, ticked by default).
- Finish its sign-in, then enable the app under the bot's Settings → Connected
  apps. Enabling it for one bot does not enable it for other bots.
- When an app's sign-in ends, Connect apps in the sidebar gets a red dot and the
  Inbox shows it with a Reconnect button. Until you reconnect it, a routine that
  reads the app and has nothing else to report shows as failed. To repeat a run
  you missed, open the routine and press Test run.
- Finish the sign-in in a browser where you are signed in to HeyGofer. A connect
  link is for the account that made it: if someone else finishes the sign-in,
  the connection is removed.
- Composio tools and their argument schemas are fetched from the selected app,
  not from a fixed tool list. The bot finds them through tool search.
- A requested approval runs that exact call once. The bot resumes with the
  result after approval; a blocked tool never runs.
- A usage note tells bots how to use an app ("Always draft, never send").
- Several accounts of one app (a work and a personal Gmail): on the app's page,
  Add another account and name it. Bots use the default account unless you name
  another ("send it from my personal Gmail"); a card says which account it uses,
  and Always allow covers only that account. App events stay on the default one.
- Add your own: a remote MCP server, any API with an OpenAPI 3 document (JSON or YAML),
  or a GraphQL API: each operation or root field becomes a tool; reads and
  queries run under your permissions, other calls and mutations ask first. An
  API signs in with a token or a header. Find a server searches the public MCP
  registry and fills in the address of the one you pick.
- Some servers do not let apps register by themselves. On the server's page,
  click Connect, open "The server gave me a client ID", copy the callback
  address into the server's developer settings, then paste the client ID (and
  secret, if any) it gives you and connect. Disconnect keeps them; Remove server
  deletes them.
- Ask a bot to add a remote MCP server by its address: it shows a card with
  the address, and once you allow it the server is added and turned on for
  that bot. A server that needs a key is added under Add your own instead, so
  the key never goes through the chat.
- Reads and writes each have a permission: automatic, needs approval, or off.
- Some apps sign in through a service that holds their tokens; the connect
  screen says so.
