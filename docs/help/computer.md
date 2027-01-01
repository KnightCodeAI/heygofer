# The computer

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
