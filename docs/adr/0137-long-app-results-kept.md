# 0137. A long app result is cut with a marker and kept for a day for read_result

- Status: accepted
- Code: `packages/core/src/connectors/long-results.ts` (`shownResult`, `readKeptResult`, `readResultTool`)

## Context

App tools can return megabytes. Truncating silently gave the bot JSON that stopped mid-value with no sign it was cut,
and the paging token or the rows it asked about could be past the cut.

## Decision

The bot sees the first 40,000 characters and a line saying where it was cut and how to read on. The whole result (up to
2,000,000 characters) is kept for a day in `bot_meta`, five per bot, so `read_result` works from any process.

The engine passes on at most 50 KB and 2,000 lines of a tool's result, in whole lines (`outputLimits`). 40,000 Chinese
or Hindi letters are about 120 KB, and on one line the engine dropped all of them. So a part also ends at 46,000 bytes
or 1,900 lines (`packages/core/src/web/output-size.ts`), measured as the fence writes it: it puts spaces into runs of
tildes. The line that says how to read on names the place. That line is ours, so the tool gives it beside the text, not
in it, and it stands after the fence of ADR 0101; in the note about an approved tool it stands before the fence.

## Consequences

Results stay within the context budget without losing data. Silent truncation brings back the misread JSON.
