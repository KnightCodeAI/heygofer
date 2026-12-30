# 0101. Every tool result is fenced as outside text unless the tool is on the trusted list

- Status: accepted
- Code: `packages/core/src/agent/outside-results.ts` (`TRUSTED_TOOLS`, `passesAsIs`, `fenceOutsideResult`, `OWN_REPLIES`), `packages/core/src/agent/agent.ts` (`afterTool` hook)

## Context

Web pages, search results, the computer's screen and shell, files, connected apps and MCP servers all return text an
attacker can write. Routine triggers, room messages and other bots' messages already reach the model fenced as data.
New app and MCP tools appear without code changes.

## Decision

Deny by default: a result passes as-is only for the bot's own tools in `TRUSTED_TOOLS` (their output is the bot's
state or the product's words; conversation history is included because it holds the owner's words and outside parts
were fenced on arrival, and a piece cut from a longer fenced message gets a fence of its own; `start_coding_task`
returns only the product's words, and the run's later summary is fenced where it arrives). Everything else is wrapped with an opening and closing notice. Text that spells the fence is
broken up so a page cannot close the block. The engine's output limits (50 KB, 2,000 lines) run after this hook and would
cut one of the two notices off, so the hook shortens the text itself first, and says so: the shell's from its start, all
others from their end. Errors, control results, exact card replies other code matches on, and nested calls (whose
caller's result is fenced) pass unchanged. A failed shell command is fenced all the same: its result is what the command
printed, which can be a web page.

Text goes through `fenceSafe` (`packages/core/src/web/outside-fence.ts`) before it is fenced, everywhere a fence is
written. It breaks every run of three or more tildes, also lookalike ones (`～`, `〜`, `∼` and others) and ones with
invisible characters or combining marks between them, and a copy of the closing sentence. A sender's name in the opening
line is escaped the same way and kept to one line. Posts held from other bots in a channel get a fence of their own.
Replacing only `~~~` left a fence line inside five tildes and let a lookalike pass for one. A mail's subject goes inside
the fence with its text: its sender writes both.

## Consequences

A new tool is covered without anyone listing it. Adding a tool to `TRUSTED_TOOLS` is a security decision. An
allow-list of tools to fence instead would leave every new app tool unfenced; fencing only one end would lose the
notice when output is truncated; fencing card replies would break the reply guard that looks for them.
