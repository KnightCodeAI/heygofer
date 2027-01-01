# The desktop app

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
