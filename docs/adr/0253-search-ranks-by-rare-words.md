# 0253. Search over notes and old messages ranks by the words that tell them apart

- Status: accepted
- Code: `packages/core/src/memory/words.ts`, `searchNotes` in `packages/core/src/memory/search.ts`, `HistoryIndex.search`
  in `packages/core/src/memory/history.ts`

## Context

Three things used the same word search: the notes recalled for a message, `past_notes` and `search_history`. It
matched any word of two letters or more, whole words only.

- "What did we decide about the Lisbon trip?" matched every message with "what", "did" or "the". `search_history` showed
  the newest of them, so the one with "Lisbon" could be on page nine.
- "invoice" did not find "invoices".
- Chinese, Japanese and Thai have no spaces, so a whole sentence was one word and nothing was found.
- With a long pasted mail and "when does she land?" under it, the mail's words decided which notes were recalled.

## Decision

- Words such as "the" and "what" are dropped, unless the query has no others.
- A word counts more the fewer notes or messages have it, and a result's score is the sum over its words. Equal ones
  come newest first.
- A word of five letters or more matches as a beginning; a shorter one matches in singular and plural.
- Text without spaces is cut with `Intl.Segmenter`. Those words, and joined text such as an address, a date or an id, are
  looked for anywhere in the text.
- For a message over 200 characters, its last question, or else its last sentence, is ranked on its own too, and the two
  lists take turns.

Notes are ranked in the process: a bot has at most a few thousand. Messages are ranked by Postgres over the index they
already have.

## Consequences

Results no longer come newest first, so the tool says that a later message can correct an earlier one.

A word that is in most messages costs the most, because each is counted: on 50,000 messages "weekly schedule", with
"weekly" in all of them, took 5.5 seconds the first time and others 0.5 to 1.5. Ranking 2,000 notes took 67 ms.

Stop words are English only. In another language common words stay, and weigh little because they are everywhere.

The `notes.search` column and its index are no longer read. They stay until a migration removes them.
