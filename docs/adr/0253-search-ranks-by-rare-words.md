# 0253. Search over notes and old messages ranks by the words that tell them apart

- Status: accepted
- Code: `packages/core/src/memory/words.ts`, `packages/core/src/memory/within.ts`, `searchNotes` in
  `packages/core/src/memory/search.ts`, `HistoryIndex` in `packages/core/src/memory/history.ts`

## Context

Three things used the same word search: the notes recalled for a message, `past_notes` and `search_history`. It
matched any word of two letters or more, whole words only.

- "What did we decide about the Lisbon trip?" matched every message with "what", "did" or "the". `search_history`
  showed the newest of them, so the one with "Lisbon" could be on page nine.
- "invoice" did not find "invoices".
- Chinese, Japanese and Thai have no spaces, so a whole sentence was one word and nothing was found.
- With a long pasted mail and "when does she land?" under it, the mail's words decided which notes were recalled.

## Decision

- Words such as "the" and "what" are dropped, unless the query has no others.
- A word counts more the fewer notes or messages have it, and a result's score is the sum over its words. Equal ones
  come newest first.
- A word matches its singular and plural, and from five letters on also as a beginning. Only the word as written is
  matched as a beginning, not the forms made from it: "John" must not find "Johnson" through "johns", nor "passes" find
  "passenger" through a wrong singular. A plural of a two-letter word is not looked for, and a common word is never
  taken for a form of another: "WA" must not find "was", nor "wills" find "will". A name and the same name with an s
  find each other ("Pari" and "Paris"): nothing tells them from a plural. In messages, a word of two or more
  characters with a digit is looked for in its plural, too: "F-35 order" ranks "Two F-35s were ordered." first, and
  "W2" finds "Both W2s arrived." In messages, "plus" and "iris" are taken for plurals, so they do not find "pluses" and
  "irises".
- An emoji's invisible second character is dropped, or an address written right after one is not found. After a letter
  or a digit it stays, as Postgres keeps it there.
- A number after a hyphen is not looked for with its sign. Postgres often keeps it as a negative number ("LH-441" holds
  "-441"), and we tried to look for both. But each such number also finds every date or id with the same number after a
  hyphen, and whether Postgres split the text is not known from the question: "db-02" in "db-02.prod.acme.example" is
  one word with the rest, so "Is db-02 down?" ranked a date in February level with it.
- Instead, a part of a date, an address or an id counts in every message that holds the whole. Postgres keeps
  "31.12.2026" as one word, so without this "Paid 12 of 31 invoices in 2026." came before the message with the date.
- Upper case is lowered the same way on both sides. JavaScript writes the last letter of "ΟΔΟΣ" as ς and Postgres as σ,
  and "İ" becomes two characters in JavaScript and, depending on the database's locale, one or two in Postgres. So
  both sides use σ, a message is also searched for
  the ς that people type, and "İ" is lowered to a plain "i".
- Text without spaces is cut with `Intl.Segmenter`. Those words, and joined text such as an address, a date or an id,
  are looked for anywhere in the text. A joined part ends where Chinese, Japanese, Korean or Thai letters start, since
  those are written right against an address. An address that has such letters before its @ is looked for by its domain
  and by the name. The query is put into the usual composed form (NFC) and no stronger one: the stored
  messages are not normalized, and a stronger form would split a Thai word they hold whole.
- For a message over 200 characters, its last question, or else its last sentence, is ranked on its own too, and the
  two lists take turns.
- A search has limits: 2,000 characters are read, ten words are looked for in messages, and the database gives up
  after five seconds. The model writes the query, and a mail or a page can steer the model.
- At most three searches of messages run at a time in a process, and the others wait their turn. The API and the worker
  have eight database connections each. A bot that searched eight times at once held them all, and nothing else of any
  account got through for up to ten seconds. The five seconds of a search count from its own start, not from the wait.
  The search on the owner's screen (ADR 0260) takes its turn in the same queue. A search that is stopped while it waits
  leaves the queue at once.
- One account runs at most two of the three. A free place goes to the waiting account with the fewest searches running,
  and between equal ones to the one served longest ago. So a bot with many long searches does not hold up the others.
- From five words on, the positions in the stored word lists are dropped once for the search (`strip`), so that they are
  not unpacked again for each word. For fewer words that costs more than it saves. Postgres reads a word such as
  "H₂O" or "5e3b91c" as two that stand side by side, which needs the positions, so with one of those they stay.
- A page's cursor names the newest message of the first page, so later pages keep its order.

As before (ADR 0155): every read checks that the reference is this bot's own message, because an id from the model is
not authorization, and secrets are redacted before indexing and in every excerpt.

`read_history` gives 2,000 characters of a message. A longer one comes with its length and with the place where the next
part starts, and the bot can read on from there. Each part of a stranger's message is put in the outside fence. The
engine cuts a result at 50 KB, so when many long messages stand around the asked one, less is shown of each of them; the
asked one keeps its 2,000 characters.

Notes are ranked in the process: a bot has at most a few thousand.

## Consequences

Results no longer come newest first, so the tool says that a later message can correct an earlier one.

The account rules of the database keep Postgres from using the text index, so every search reads all of the bot's
messages, as before. On 50,000 messages a search takes 0.3 to 0.9 seconds, and longer when many are long.
Ranking 2,000 notes takes under 0.1 seconds, and up to 0.6 seconds for Chinese or Thai notes of 1,000 characters, most
of it to cut them into words. More than four words that are looked for anywhere in the text are found in one pass over
the notes (the Aho-Corasick method), which takes about the same time however many they are and however alike they start. One
pass for each word took seconds for a long Chinese message or for one made to be slow, and no other bot's work could go
on meanwhile.

Stop words are English only. In another language common words stay, and weigh little because they are everywhere.

A Latin word written against Chinese text ("PDF文件") is found in notes but not in messages, where Postgres holds both
as one word.

The `notes.search` column and its index are no longer read. They stay until a migration removes them.
