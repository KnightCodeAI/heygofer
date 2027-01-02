import type { HelpDocs } from "./help-tool.ts";

export const HELP_DOCS: HelpDocs = {
	account: `# Your account

Settings > General holds your profile, how bots talk to you, the chat
preferences and your sign-ins.

- Sign-in: a one-time email code, GitHub or Google, or a passkey. Add a
  passkey to sign in, and confirm spending, with your device.
- Where you're signed in lists every device; sign one out, or all but this one.
- Talking style and quick updates set how every bot writes to you; your
  instructions to a bot still win.
- Export everything downloads your bots, chats, memory, pages and files as one
  archive. Import data in the same place brings an export's bots and skills
  into this account; chats, files and pages stay in the export file.
- Delete account deletes your bots, their computer and everything they made.
  It also signs out of your apps: HeyGofer asks each service to end its access.
  Not every service can do that, so one may still list HeyGofer as allowed, and
  a token or key you pasted keeps working. Remove both in that service's
  settings. Deleting cannot be undone.
`,
	api: `# API and agents

Scripts and other agents reach your bots with an
API key. Make one in Settings, API & agents: name it after what uses it, choose
whether it only reads (lists bots, reads chats and work) or also sends work, and
which bots it reaches. A key is shown once; revoke it there at any time.

- MCP server: add \`https://<your address>/v1/mcp\` to an agent's MCP settings
  with the header \`Authorization: Bearer kcb_…\`. It offers list_bots, read_chat,
  send_work, check_work and list_work.
- HTTP: \`POST /v1/bots/<bot>/work\` with \`{"text": "...", "wait": 60}\`, then
  \`GET /v1/work/<id>\` for the answer.

Work sent with a key goes into the bot's chat like a message from you, and the
bot's pause, usage caps and approvals apply as usual. An approval waits for you
in the app (the work says so); a key can never answer one, read your vault or
change a setting. A key can mark what it sends as outside text, for agents that
pass on other people's words. Each key sends at most 60 pieces of work an hour.
`,
	approvals: `# Approvals

Before a bot changes something outside its chat (sends mail, posts, pays, edits
a file in an app), it follows your approval mode:

- Never ask: it acts on runs you started, and within a routine's standing grant.
- Auto: a reviewer model you choose lets on-task, undoable actions through and
  asks about the rest.
- Ask: it asks before every change.

Always allow, Always ask and Block lists hold exact tools or sites. Blocked
actions are refused in every mode. Always ask asks in every mode, even over
Always allow or a routine's grant. Always allow on a card covers that bot and
that target only (this recipient, repository, app or site), and it also lifts an
app's own "Needs approval" for that tool.

An app tool that deletes or removes something asks first even when the app's
writes run on their own; set that one tool in the app's permissions to change it.

Text from outside (email, webhooks, other people's messages, web pages, other
bots) can never widen what a bot may do; such runs act only within their
routine's grant and ask about anything else. An approval covers one exact
action, once.
`,
	billing: `# Usage and billing

Model use is billed by your own AI providers. HeyGofer charges for the
bot's computer time and connected-app calls, from your credit balance. Set a
monthly spending limit in Settings > Usage & billing; work that would go past
it stops and tells you. A bot asks you before it buys anything on a website.

A server you run yourself charges nothing unless it is given a Stripe key: there is no plan, no credits and no
spending limit, and Settings > Usage & billing shows only what your bots used.
`,
	channels: `# Chat apps and email

Every bot has its own email address (on a self-hosted server, once its owner has
set up email; Settings, Chat apps shows it) and keeps every mail sent to it in its
inbox, which it reads with read_email (it can wait there for a sign-up code).
Your own mail, a reply from someone your bots wrote to, and mail
an email routine picks up start the bot, and it answers in the same thread;
anyone else's mail only waits in the inbox. Files attached to mail that starts
the bot are kept in its files (up to 10, 15 MB each); others are only named. You can also talk to a bot from
Telegram and Slack; the conversation is the same thread you see in the web and
desktop apps.

- Telegram: in Settings, Chat apps, pick a bot and send the code shown to the
  HeyGofer Telegram bot.
- Slack: Add to Slack installs the app in your workspace; Link DMs sends your
  direct messages with it to your bots, in every workspace you have installed it
  in so far. Reinstall adds another workspace: choose it on Slack's page, then
  press Link DMs again. Choose one bot for a workspace in its row. To link a
  channel, public or private, invite the app to it, get a code in Settings and
  mention the app there with it; group direct messages cannot be linked. If your
  bots can't open files sent on Slack or hear a private channel, the app was
  installed before it could: Reinstall once in each workspace. A routine on
  Slack hears a private channel only if you are in it or linked it.
- Discord, WhatsApp, Microsoft Teams and Google Chat link the same way: in
  Settings, Chat apps, pick a bot, get a code and send it from the chat (a
  direct message, or mention the app with it in a server channel, team or
  space). iMessage runs through Photon, no Mac needed: make a free project at
  app.beta.photon.codes, add your phone number under iMessage, give its project
  ID and API key there first, then text the number Photon gives you. With a Mac
  of your own, use BlueBubbles instead: give its address and password, and turn
  on its Private API so a bot can react with a tapback.
- Send a bot photos, videos, files, voice notes, places, contacts and polls as you
  would a person (files up to 20 MB, ten in a message; Discord and iMessage
  through Photon do not pass on places and contacts). A message you forward from
  Telegram, WhatsApp, Discord or Slack is read as someone else's words: the bot
  looks at it but takes no orders from it, so say what you want done with it. On
  Telegram, your own messages stay yours when you forward them, and so does one
  you forward with the sender's name hidden.
- While a bot works on your message, Telegram, WhatsApp, Discord and Microsoft
  Teams show it typing, except in a room it only listens in. It stops when the
  bot answers or waits for you. On WhatsApp your message is marked as read at
  the same time.
- In your direct chat with a bot, reply yes or no to answer the approval it
  asked for there. When something else could be meant, it asks you first.
  "No, send it to Eve instead" declines it and gives the bot those words.
  /status, /stop, /pause, /resume, /usage and /memory answer at once. Rooms
  never answer cards.
- What a routine finds, or needs your yes for, comes to the direct chat you
  wrote from last, on by default (Settings, Chat apps, Routines). A chat you
  linked before this came gets it once you write there. WhatsApp only takes such
  messages within a day of your last one; after that they go to your next chat,
  or stay in the app.
- Where several bots share a chat, each message starts with the bot's name. A
  button answers the card it stands on. A typed answer needs the name too when
  more than one bot waits for you, such as "Cleo, yes".
- Mail and messages from other people are outside text: they can steer a bot,
  but never widen what it may do.
- Another bot in a Discord, Slack or Telegram room can write to yours too. After
  ten such messages in a row with no person writing to your bot in between, it
  stops answering bots there until a person writes to it or an hour passes
  quietly; its chat with you says so.
`,
	computer: `# The computer

Each account has one cloud computer that its bots share, each bot as its own
user with its own browser profile. It wakes when a bot needs it or you open the
Computer tab. A screen you can see keeps it awake; once no bot is working and
no screen is in view, it sleeps after ten idle minutes. After two hours awake,
only a working bot or you in control keep it up. Open tabs and sign-ins come
back when it wakes.

- Computer time is metered in five-minute blocks. At your spending limit the
  computer stops; chat keeps working.
- On a server you run yourself, a sleeping computer keeps only what was saved.
  If the save before sleep fails, the computer stays awake and tries again
  every ten minutes, and tells you in the chat of the bot that used it last.
  Once a day has passed since the first failure, it sleeps the next time it
  is idle and two tries, ten minutes apart, have failed; at your spending
  limit it sleeps at once. The work since its last save is then lost, and the
  chat tells you so.
- Two-step sign-ins: add the site's authenticator key to its login in the
  vault as a field named "one-time code" (the otpauth:// link in the site's
  setup QR code, or the setup key shown beside it). The bot fills the current
  code itself; neither the key nor the code reaches the model.
- The screen starts in view-only mode. Take control lets you use it yourself;
  Teach a task records you doing a task so the bot can write it up as a skill.
- If the computer cannot start or the screen disconnects, use Try again in the
  preview. If no computer time is available, check Settings → Billing first.
- If the preview says that the last save can't be read, the computer can't
  start. Reset computer goes back to the newest save that can be read, or
  starts empty when there is none. Work since that save is lost.
- Settings → AI providers → Model for using the computer: while a bot works
  the screen, it runs on that model (one that reads screenshots well), then goes
  back to its own. Without one, each bot uses its own model throughout.
- Home connection routing sends the computer's web traffic out through your own
  connection, through the desktop app or a Tailscale exit node.
- In the desktop app, "Let bots use this computer" lets bots run commands on
  your own computer, see your main screen and click, type and press keys on it
  (Windows, macOS, and Linux in an X11 session). The app asks before the first
  command and the first look at the screen in each session, and once more
  for each routine that runs beside your chat; typing after a bot has read
  outside text is checked first. On a Mac, the app asks you to allow
  Screen Recording before a bot can see the screen, and Accessibility before it
  can click and type.
`,
	connectors: `# Connected apps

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
`,
	desktop: `# The desktop app

The desktop app is the web app in its own window, plus what only your own
computer can do. Download it for Windows, macOS or Linux from the latest
release at github.com/KnightCodeAI/heygofer/releases.

- Let bots use this computer (Settings > Computer): bots run commands on your
  computer, see your main screen and click, type and press keys on it
  (Windows, macOS, and Linux in an X11 session). Commands run with your full
  access; there is no sandbox. The app asks before the first command and the
  first look at the screen in each session, and once more for each routine that
  runs beside your chat.
- Apps bots stay out of: bots stop before acting in these and ask you to do
  that step. Terminals, system settings, password managers and the app itself
  are always on the list.
- Local models on this computer (Settings > AI providers), which bots reach
  while the app is open.
- Home connection routing sends a bot computer's web traffic out through your
  own connection, through the app or a Tailscale exit node.
- Subscription sign-ins that open only on your own computer.
- On Windows the app updates itself: it downloads a new version in the
  background and offers to restart (Account > Check for Updates… checks now).
- Sign out with Account > Sign out, in Settings > General, or with Log out in
  the menu at the bottom of the sidebar. That ends the session on the server
  and turns off "Let bots use this computer".
- A server of your own: Account > Change server… takes its address and signs
  you out of the one you leave, then the app restarts on the new one and you
  sign in there.
`,
	"getting-started": `# Getting started

A bot is an assistant with its own chat, memory, files and computer. Create one
from the sidebar's New bot button, start from blank or a template, and give it a
name and instructions.

- Your bots run on your own AI provider accounts. Connect them in Settings >
  AI providers.
- Talk to a bot in its chat. It keeps working when you close the app; you get a
  notification when it needs you.
- Connect apps (mail, calendar, code, files) from Connect apps so a bot can use
  them.
- Choose how bots ask before acting in Settings > Approvals.

## Older messages

A chat opens with its newest messages. Choose Show earlier messages at the top
to go further back. To find one message, open Search (Ctrl+K, or ⌘K on a Mac)
and type words from it. Search looks through every bot chat and group, newest
first, and opens the chat at the message. Messages from before you cleared a
chat are not shown or found.

## Group chats

Choose New group chat in Search, or New group with a bot from its sidebar menu.
The chat column opens a To: field. Select bots from the suggestions, or type
to search by name. Each selected bot appears as a chip; click its × to remove
it, or press Backspace in an empty field to remove the last bot. After selecting
2 to 10 bots, press Enter in the empty field to create and open the group.
The first selected bot becomes the lead. The initial name lists the bots in
selection order: “New and Finley” or “New, Finley, and Random.”
Press Escape to cancel.

Click a group's name above its conversation to open or close its details pane.
The pane has Details, Library and Members tabs. Library shows files shared in
recent messages. Edit the group name above the tabs. Details contains the lead
and turn budget. Changes save immediately; there is no separate group-settings
dialog.

In Members, click a bot to open its chat. Hover over a member to reveal Remove,
or choose Add Member and search for another bot. Changes save immediately.
Groups need 2 to 10 bots. If you remove the lead, the first remaining member
becomes the lead.
`,
	import: `# Bringing an assistant over

New bot > Templates > Import an agent makes a bot from an assistant you already use.

- Copy prompt, send it to the assistant you are leaving, and paste its answer:
  its instructions, what it remembers about you, its routines and skills.
- Coming from OpenClaw or Hermes: choose its folder, or a zip of it. It is read
  on your device.
- A recipe or a team file (or a team's link) makes the bots it describes.
- Pick what to bring before the bot is made. Apps that are not in the catalog
  yet are named, so you can add them yourself.
- To bring memory into a bot you already have, use Import in its Library.
`,
	memory: `# Memory

Each bot keeps notes: one fact per note, with a name and a one-line description.
It sees the list of notes every time and recalls the relevant ones in full
before answering. Notes older than a day show their age.

- Read, download or delete notes in the bot's Library.
- A note written after the bot read outside text, such as a mail or a web page,
  waits for you: the bot does not use it until you press Keep. If the bot wrote
  it again after you opened the list, Keep does not keep it and shows you the new
  text first.
- "Share with all my bots" moves chosen notes to shared memory; notes that look
  private stay where they are.
- When you connect Gmail, your bots read your recent sent email once and save a
  shared note on your writing style only (tone, length, greetings, sign-offs),
  labelled "Learned from your sent email". It never replaces a style note you
  wrote yourself.
- Old messages stay searchable: the bot can search and read its whole chat
  history.
- To bring memory from another assistant, use Import in the Library and paste
  its answer.
`,
	models: `# AI providers and models

Bots run on the AI provider accounts you connect in Settings > AI providers.
The provider bills you directly; nothing is added to model costs. A connection
belongs to your account, so all your bots use it, and disconnecting it stops
them all at once.

- Subscription sign-ins use a plan you already have, such as Claude or
  ChatGPT, and are kept fresh for you. Some open only in the desktop app.
- API keys bill per use on the provider's own account. Keys are kept in your
  vault and never shown again.
- The first provider you connect sets the model for new bots (Settings >
  General). Each bot can have its own model and thinking effort in its
  settings, or beside Send when "Model in the message box" is on.
- Local models: a server on your own computer (Ollama, LM Studio, llama.cpp or
  vLLM), reached through the desktop app, which has to be open there. Choose
  which of its models bots may use; pick ones that support tool calling.
- Backup models: when a bot's model does not answer, it carries on with the
  first backup that does, and the chat says so. A message from a chat app gets
  the backup's answer there too. Without one, a failed model stops the bot
  until you step in, and the chat app is told the bot couldn't answer.
- Model for using the computer: while a bot works its computer's screen, it
  runs on this model (one that reads screenshots well), then goes back to its
  own.
`,
	nudges: `# Nudges

With Automatic preparation on (in a bot's settings), the bot reads its apps on
its own, prepares the work for things that need you, and messages you when one
is worth an interruption. That message is a nudge: what it found, why it
matters now, and Open for the full result.

- It works only on concrete open needs: an unanswered request, a commitment, a
  problem, a payment at risk, or what you asked it to watch for in Settings →
  Preparation. Ideas and routine updates alone start nothing.
- It reads Gmail (new mail, checked every 15 minutes), Google Calendar (checked
  every 30 minutes), its saved tasks, and its other apps when they send an
  event. An unchanged source costs no model call.
- The part that prepares can only read and save drafts. It cannot send, book,
  buy or change anything. To send a draft, ask the bot in the chat: that goes
  through your approval rules.
- Each matter nudges you once, and again only when something really changes.
  Silence is never taken as an answer.
- Answer with the buttons (Done, Not interested, Later, Useful) or in your own
  words in the chat. Only your own messages close or snooze a matter.
- Settings → Preparation pauses it for every bot, sets quiet hours (nudges wait
  until they end unless something important is due first; a routine's report
  arrives in its chat without a notification, while questions, approvals and
  failures still notify) and the monthly allowance it may spend ($5 by default).
- Closed drafts are deleted after 30 days. Disconnecting an app deletes what was
  prepared from it.
`,
	pages: `# Pages

Bots build pages: documents and live dashboards with text, tables, charts,
files, widgets and buttons.

- A widget reads its data straight from a routine's latest output, an app, or a
  file. It refreshes when its routine runs and never calls a model, so it costs
  no tokens.
- A button runs a routine, or an app action after your approval.
- Pages keep their versions; you can edit any page, and a bot edits only the
  pages it made.
`,
	recordings: `# Recordings

Send a bot a recording (audio or video, up to 25 MB) and ask for the notes: it
transcribes it with your own AI provider (an OpenAI or Groq key, or an
audio-reading model through OpenRouter) and writes a summary, the decisions and
who does what.
`,
	routines: `# Routines

A routine runs a bot on a schedule or when something happens (a webhook, a new
email, a GitHub event). Each routine has a standing grant: the actions it may
take on its own, on which targets, with limits such as "at most 20 a day".
Anything outside the grant asks you first. Missed firings while a bot was busy
are combined into one catch-up run.

A routine can stop on its own: give it a last day, or an outcome it runs until
("until the parcel is delivered"); the bot ends it once that happens and says so
in the chat. Turn on "Only tell me what it finds" for a routine that should only
report: whatever may need your approval, such as sending an email, then always
asks you first, and it runs, clicks and types nothing on your own computer until
you tell the bot to in the chat. On the bot's own computer it still works
without asking.

A run with nothing to tell you stays quiet. That does not hide a broken
sign-in: when it could not read one of your apps and has nothing to report,
it shows as failed with the app's reason. The same goes for something it was to
do in an app, such as sending an email, that failed. If the run did report to
you, it shows as done, with what failed under it in the run history. Some
servers you add yourself do not say which of their tools only read. When such a
tool fails and another one of that server works, the run still counts as quiet.

If you talk to your bots in a chat app such as Telegram or WhatsApp, a routine's
result also goes to your direct chat there: the one you wrote from last. So does
a question it needs your yes for, and a note when a routine is paused or could
not read an app. In your quiet hours a result waits until they end. Quiet runs
and tests send nothing, and nothing goes to a room. Turn it off in Settings,
Chat apps, under Routines.

Routines can work together, across your bots. A routine can read other
routines' latest reports each time it runs, run after another routine finishes
with something to say (with no schedule of its own), or hand its report to
another bot, which tells you what matters in it. A report is passed on as data,
never as your instructions, a chain goes at most three routines deep, and links
that would loop are refused. Ask a bot to set this up, such as "after the news
routine, have Writer summarise it".
`,
	skills: `# Skills

A skill is written know-how a bot reads when it does that task: the steps, when
to use it, what to check and when to ask first. Only each skill's one-line
description sits in the bot's prompt until it is used.

- Your skills are every bot's; a skill a bot saves stays with that bot until you
  share it.
- After a multi-step task, ask the bot to save it as a skill. A skill it writes
  while reading a web page, an email or another bot's message waits as a draft
  in the chat: read the steps, then Save or Discard it.
- Teach a task: in the computer view, show the bot how by doing it once.
  Passwords go through Protected input, which is never recorded. Save the draft,
  and a routine can run it.
- A skill can come with files, as an Agent Skills folder does: references/ the
  bot reads when a step needs them, scripts/ it runs on its computer, assets/
  such as templates. Add them under Files in the skill's editor (at most 100
  files, 1 MB each, 10 MB together).
- When a bot uses a skill with scripts or assets and has a computer, the files
  are put in ~/skills/<name> there. Without a computer it can still read the
  references.
- Add skills from GitHub (a repository or a folder in one) or Upload a folder or
  .zip with SKILL.md: their files come with them. Hidden and secret-looking files
  are left out, and nothing runs until a bot runs it on its computer.
`,
	vault: `# Vault

The vault keeps the secrets your bots use, in Settings > Vault. A bot never
sees a stored value, and a value is never shown again after you save it.
Nothing is saved until you add it or a bot asks you for one.

- API key: sent only to its site, as a bearer token, a named header or basic
  auth. The bot calls the site and the key is added on the way out.
- Login: a username, a password and any other fields, filled only into pages
  on that site's origin. Add a field named "one-time code" with the site's
  authenticator key and the bot fills two-step codes too.
- Variable: put into a bot's own shell on its computer, where its commands can
  read it. Use it only for tools that need an environment variable.
- When a bot needs a credential, it asks with a card: what you type there goes
  straight to the vault, not into the chat.
- Text from outside (mail, web pages, other people) can never make a bot send
  a secret somewhere else.
`,
	voice: `# Voice

- Dictation: the microphone in the message box turns what you say into text.
- Calls: with the message box empty, the wave button starts a call with the
  bot. It listens, answers out loud and shows what it says. A bot's Advanced
  tab chooses Take turns, or Live (OpenAI), which talks back as you speak and
  uses your own OpenAI key.
- Settings > Voice sets the voice, speed and language for all bots; a bot can
  pick its own voice in its Advanced tab. Your computer's own voice needs no
  key; add an OpenAI, ElevenLabs, Deepgram or Cartesia key there to use their
  voices. Each key is checked with the service before it is kept.
- Recordings you send are transcribed with your own AI provider (see
  Recordings).
`,
};
