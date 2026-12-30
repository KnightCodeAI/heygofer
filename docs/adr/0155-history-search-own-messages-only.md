# 0155. History search returns only this bot's messages, with secrets redacted

- Status: superseded by 0253
- Code: `packages/core/src/memory/history.ts` (`HistoryIndex`, `historyTools`)

## Context

`search_history` and `read_history` keep old messages reachable after they leave the prompt; the model supplies the
references it reads.

## Decision

Every read checks that the reference is this bot's own message: a model-supplied id is not authorization. Secrets are
redacted before indexing and in every excerpt. Results are newest first, so later corrections come before what they
corrected.

## Consequences

A bot cannot read another bot's history by guessing ids, and a pasted credential never comes back through search.
