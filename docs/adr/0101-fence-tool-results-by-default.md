# 0101. Every tool result is fenced as outside text unless the tool is on the trusted list

- Status: accepted
- Code: `packages/core/src/agent/outside-results.ts` (`TRUSTED_TOOLS`, `passesAsIs`, `fenceOutsideResult`), `packages/core/src/web/own-words.ts`, `packages/core/src/agent/agent.ts` (`afterTool` hook)

## Context

Web pages, search results, the computer's screen and shell, files, connected apps and MCP servers all return text an
attacker can write. Routine triggers, room messages and other bots' messages already reach the model fenced as data.
New app and MCP tools appear without code changes.

## Decision

Deny by default: a result passes as-is only for the bot's own tools in `TRUSTED_TOOLS` (their output is the bot's state
or the product's words; conversation history is included because it holds the owner's words and outside parts were
fenced on arrival, and a piece cut from a longer fenced message gets a fence of its own; `start_coding_task` returns
only the product's words, and the run's later summary is fenced where it arrives). Everything else is wrapped with an
opening and closing notice, failed results and ones that end the turn too: a failed command or browser step returns a
page as well as a good one. Empty results and nested calls (whose caller's result is fenced) pass unchanged.

The product's own words stand outside the fence, and only the code that writes them says which they are. `ownWords` and
`withOwnWords` (`packages/core/src/web/own-words.ts`) put them in parts of their own at the start or end of a result and
count those parts in the result's `details`, which no outside text reaches; the hook reads the count and removes it. The
computer check, the guard, block rules, the repeat guard, a purchase that waits for the owner, a gated action's reply,
which browser step failed or may have happened, that a command or click on the owner's computer may have happened when no
answer came, and the line that says how to read on (ADR 0137) are written this way.
Own words never quote outside ones: a button's name, a dialog's text, a page's address or site, the reason a check gave
(a model wrote it after reading outside text), an app tool's name and a service's error go inside the fence or are left
out. A check answers with both apart (`Refused`: `said` and `about`). What the bot itself named is left out too, or cut
to 80 characters where it needs to see it (`brief`). A failure the owner's desktop app reports is never taken as ours,
whatever the app says of it. Nothing is recognised by its form, since a page can write any form.

Text that spells the fence is broken up so a page cannot close the block. The engine's output limits (50 KB, 2,000
lines) run after this hook and would cut one of the two notices off, so the hook shortens the text itself first, and
says so: the shell's from its start, all others from their end. The texts around a picture share one room. The `read`
tool names the line to go on from, so its text is cut after a whole line and the hook writes that line's number anew.
Other tools that name an offset (`read_result`, `read_file`, `read_email`) cut their parts with `endOfPart`, which
measures a part as the fence will write it, so the hook never cuts them again. `read_email` measures the whole answer,
with the subject and the file names, which it shortens: their sender writes them, and the offset comes last. A
preparation's `read_source` falls back to the records' ids when even short records do not fit, since its cursor has
moved past them.

Text goes through `fenceSafe` (`packages/core/src/web/outside-fence.ts`) before it is fenced, everywhere a fence is
written. It breaks every run of three or more tildes, also lookalike ones (`～`, `〜`, `∼` and others) and ones with
invisible characters or combining marks between them, and a copy of the closing sentence. A sender's name in the opening
line is escaped the same way and kept to one line. Posts held from other bots in a channel get a fence of their own.
Replacing only `~~~` left a fence line inside five tildes and let a lookalike pass for one. A mail's subject goes inside
the fence with its text: its sender writes both.

## Consequences

A new tool is covered without anyone listing it; a refusal it forgets to mark is fenced, which is the safe mistake.
Adding a tool to `TRUSTED_TOOLS` is a security decision. An allow-list of tools to fence instead would leave every new
app tool unfenced; fencing only one end would lose the notice when output is truncated; letting a reply pass because of
its exact words would let a page that says "Done." pass too.
