# 0149. Group turns run as short transactions and give each bot only what is new to it

- Status: accepted
- Code: `packages/core/src/groups/turns.ts` (`GroupTurns`)

## Context

A group chat asks several bots for turns. Each answer is a model call that takes seconds.

## Decision

Each step (issue, ask, close) is its own short transaction, so a model call never holds a pooled connection. A member
gets only the messages after the last one it was given when it answered (ADR 0239): given the whole thread it would
answer an old question again. A result for a cancelled or superseded turn is rejected by its turn id, so a late answer
never lands out of place, and a turn budget stops bots passing work round forever.

## Consequences

One slow model cannot exhaust the pool. Wrapping a turn in one transaction would hold a connection per member.
