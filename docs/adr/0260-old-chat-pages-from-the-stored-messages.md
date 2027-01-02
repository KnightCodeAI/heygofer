# 0260. Older chat pages come from the stored messages, start where a turn starts, and go through the chat's own view

- Status: accepted
- Code: `packages/adapters/src/chats/`, `packages/core/src/threads/stored-entries.ts`, `project` in
  `packages/core/src/threads/live-view.ts`, `packages/ui/src/client/older-messages.ts`

## Context

A bot that was idle is closed, and opens again at the next message with its last 50 to 100 stored entries. The chat,
its history route, search and Export chat all read that short view, so everything older was still stored and could not
be reached by its owner.

## Decision

- An older page is read from the stored entries and turned into messages by `project`, the same function that makes
  the live chat. What the chat hides (a quiet run, a note to the bot, an answer to another bot) depends on the entries
  before it, so a page always starts where a turn starts. The live view starts there too and names the place in
  `from`; the browser sends it back as `before`. A page cut at any other entry shows hidden text as a message, so a
  turn is read to its start however long it is, and a `before` that names no stored entry is refused.
- Pictures and long tool results stay in the database: a page does not show them, and a turn at a computer can hold
  hundreds of screenshots.
- The words an owner quotes are the owner's to send but not theirs: the browser sends the message's id with the quote,
  and the server marks it as outside text when someone else wrote that message, or when it cannot find it. The id says
  where the owner selected the words, not who wrote them: a bot repeats a mail, and the bubble of an owner's message
  shows what the owner quoted in it. So the server first looks for the words in every message from someone else, in the
  live chat and in the index of the older ones, and marks them with that author. Only then does the owner's or the
  bot's message vouch for them, and only for words in its own text. A mark too many (a word that also stands in some
  mail) costs little; a mark too few lets a mail's words pass as the owner's request.
- So a message from someone else matches more loosely than the bot's or the owner's own: in any case, after Unicode
  NFKC, and with or without the list numbers at the start of its lines, because the bot reflows a mail's lines. Only
  the first 600 characters of a quote count, the part the bot gets. The look into the index waits in the search queue,
  stops after 5 seconds, and then, or when the database fails, marks the quote "an earlier message", so that it never
  stops a message from being sent. A message from before a clear is not named: its words are "an earlier message".
- `before` and `around` come from the browser and are no authorization: the route checks that the bot is the owner's,
  and every read is limited to that bot's entries in the account's own scope.
- What the owner cleared is never read again: pages and search stop at the time of the clear.
- Search looks at the index of the bot's messages, which is filled after each run, but a hit is shown only when
  `project`, given the hit's whole turn and nothing else, shows it and the words are in what it shows.
- Search takes a word as the beginning of a word in the message, not as one of Postgres's text-search words: those
  hold `kettle-blue.pdf` as one word, and "blue" would not find it. The account rules keep Postgres from using the
  text index in either case (ADR 0253). An accent stored as a sign of its own (Mac file names) is found by asking for
  both spellings: making every stored text alike in the query took a second more in a chat of 50,000 messages.
- A question without a word of two letters or digits ("c++", "q&a") is not searched, and the answer says so.
- A single digit beside a word counts, as a whole number: "invoice 7" finds neither "Invoice 17" nor every invoice. A
  digit joined to a letter or another digit, directly or by one of `@._:/,-`, is part of that word or number, in the
  question and in the message: "invoice 7" finds neither "Invoice 7.5" nor "A7", and not "No.7" either. Letters of
  scripts written without spaces (Chinese, Japanese, Thai) do not join: "会议室 7" finds "会议室7". The bots' own search
  leaves it out, because it ranks by rare words and a digit tells it little.
- Words joined by such a sign ("room-7") are looked for as one, from the beginning of a word when they begin with a
  letter, and to the end of the number when they end with a digit: "bedroom-7", "room-70" and "room-7.5" are not found.
- An Arabic or Hebrew word is also found behind the article and the short words that are written onto it ("طبيب" finds
  "الطبيب"). Matching it anywhere would find two-letter Hebrew words in the middle of others. A word of two letters is
  found only as written: behind a prefix, "לב" (heart) would find "כלב" (dog).
- One stored message can be several messages on the screen: the owner's comment and each forward. Each is looked at and
  found by its own id.
- Results are the 50 newest. When there are more, the search says so.
- The index also holds text that the chat hides: a routine's prompt at every run, the quoted message in a reply, an
  answer to another bot. So search goes on with older matches until it has 50 that are shown, and never takes the
  newest matches for the newest messages. Prompts and quoted text are dropped before any turn is read, because they
  are many and cheap to tell.
- A search has five seconds for all it reads, and holds its place in the queue for all of it. What it found by then is
  shown with the note that there may be more. A search the browser no longer waits for stops at
  its next step.
- A reaction on an old message is answered with the reactions the message then has, and the browser puts them on the
  page it keeps: the live view says nothing about messages that are not in it.

## Consequences

A chat of 50,000 messages opens as quickly as a short one, and a page takes about 0.04 seconds. One search over it
takes 0.4 to 0.9 seconds for one word and 1.2 for two very common ones. When five seconds were not enough to look at
any match, it says that messages could not be searched, and still gives the bots, groups, pages and skills.

The turn of every answer to another bot is read, so a word that stands in about a thousand of them, and in no newer
message of the owner's chat, can use up the five seconds before an old message with it is reached. The search then
says to add a word.

The first search after this change indexes messages that no run has indexed yet, about 5,000 to 10,000 a second. After
two seconds it searches what is indexed, says that some old messages are still being prepared, and goes on indexing.
