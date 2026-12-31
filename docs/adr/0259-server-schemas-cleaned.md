# 0259. A server's tool schema loses its broken patterns and references, and nothing else

- Status: accepted
- Code: `packages/core/src/connectors/clean-schema.ts` (`cleanSchema`)

## Context

An MCP server describes each tool's input with a JSON schema, and the schema goes to the model's provider as it is.
Servers written for other regex dialects send patterns JavaScript cannot compile, and one bad pattern makes a provider
refuse every request that offers the tool. Some providers refuse `$ref`, and every provider tried refuses a schema that
refers to itself. One such tool failed every request of the bot.

## Decision

Patterns that do not compile are left out, and a schema's own `$ref`s are written out, with a limit on depth and size.
Everything else stays: integer types, numeric bounds and length limits all reach the model.

## Consequences

A part of a schema that refers to itself ends after a few levels, so the model sees less of it. Dropping more, such as
bounds a provider ignores, would make the model send arguments the server refuses.
