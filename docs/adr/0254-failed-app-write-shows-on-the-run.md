# 0254. A routine run shows the app write that failed

- Status: accepted
- Code: `packages/core/src/routines/verdict.ts` (`noteAppWrite`, `takeRunVerdict`), `writeDone` in
  `packages/core/src/connectors/app-tools.ts` and `mcp-tools.ts`, `noteOnRun` in `packages/core/src/routines/store.ts`

## Context

A routine mails a summary each morning. One day Gmail refuses the mail. The bot answers with the summary, or with
`PASS`, and the run history says "Done". The owner looks at the history, sees a week of green dots, and believes the
mail went out. 0251 covers only reads.

## Decision

Each write to a connected app or MCP server during a run is noted per tool, and so are the bot's own mail
(`send_email`) and its comments on GitHub. A request sent with a stored credential is noted by its method and address,
since one tool sends them all. The last try counts: a corrected second try clears the first, and a failure
after a write that worked stays. This differs from reads, where one that worked outweighs all others of its app: a
second mail that failed is not made good by the first.

Many MCP servers do not mark their tools, so `get_page` and `send_message` look the same to us. A failed call of such a
tool is noted as a read is (0251): any other read or unmarked tool of that server that worked in the run outweighs it. A
tool counts as a write when its server says so (`readOnlyHint` false, or `destructiveHint` or `idempotentHint` without
`readOnlyHint`: both speak only of writes) or when its name says that it deletes. For approval an unmarked tool stays one
that may write (0135): there a wrong guess would do something unasked, here it would only tell the owner each morning of
a page that the bot then found another way.

A write counts to a routine in the chat only while the routine's own turn runs (`routineRunIn`). The next turn can begin
before the end of that run is worked through, and its writes and cards are not the routine's.

- A run that says nothing is a failed run with the reasons, and the chat and a notification say so, as in 0251. This
  holds too when the bot did the work another way, such as with `send_email` after Gmail refused: nothing tells us that
  the second mail was the first one. The model is refused `nothing_new` and can report it.
- A run that ends with a report stays "Done", because the bot may have done the work another way and the owner can
  read what it says. The reason stands under it in the run history.
- `my_routines` refuses `nothing_new`, so the model reports instead. The refusal counts the writes and does not name
  them: a server chooses its tools' names, and what `my_routines` says reaches the model as our own words.

A write whose outcome is unknown says first that it may have gone through, so the owner checks before asking again.
It is never sent again by itself.

An action that ran without a card and failed is answered in its own tool call, with the reason (`gateResult` in
`packages/core/src/actions/action-tools.ts`). It used to queue a note for the chat as well, which started one more run
to tell the owner the same thing again; a routine beside the chat had its failure told in the chat, outside its run.
The note stays for what no call can answer: an action the owner allowed on a card, one that a later try ended, and one
that went out, failed, or may have gone through, while the owner stopped the turn that sent it: a stopped turn reads no
answer, and an owner who sees "Stopped" would believe that the mail was not sent. A call that the Stop itself kept from
being sent gets no note, whatever kind it is, and a mail put off for later is then not tried again. Neither does a read,
nor a tool its server did not mark: nothing was to happen outside, as far as we know.

## Consequences

Two mails by the same tool to two people count as one: when the second works, the failure of the first is cleared.
Telling them apart needs the arguments, and a corrected second try changes those too. The bot is told of each failure
and can report it.

A write by an unmarked tool that failed goes unseen in a quiet run when another unmarked tool or a read of the same
server worked. A server that marks its tools does not have this gap.

A run that was stopped is told as stopped, also when a write in it had failed.

A write that waits for the owner's approval, that they declined, or that is blocked counts as neither. What happens to
it after the card is told in the chat.
