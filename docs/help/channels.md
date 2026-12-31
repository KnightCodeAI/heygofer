# Chat apps and email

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
