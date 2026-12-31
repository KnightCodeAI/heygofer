# Routines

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
