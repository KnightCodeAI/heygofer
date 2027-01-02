# Implicit invariants

What the code relies on without checking it, in the modules where a broken invariant costs money or security:
billing, usage caps, sign-in, signed tokens, schedules, standing grants, redaction, webhooks and the vault. Each is
proved below, or refuted by a counterexample.

Proved invariants have a proof from the code. Where the input domain is small enough, the check in
`packages/core/test/invariants.test.ts` is exhaustive. Otherwise it runs against a brute-force oracle on seeded
random inputs. The SQL invariants rest on two assumptions that hold in this code: each call runs in one
transaction, and per-account tables sit behind row-level security (`0015_billing` puts `reservations`,
`credit_grants` and `balances` there).

Scope: `packages/core` modules with state, money, time or trust boundaries. The UI, the adapters and the
evals were not audited.

## Counterexamples, all fixed on this branch

C1 to C5 came from the first pass; C6 to C11 were open questions there, decided and fixed since.

### C1. `safeNext` let a sign-in redirect leave the site (open redirect)

Invariant: the result is a path on this origin.

Counterexample: `safeNext("/.//evil.example")` returned `//evil.example`. The URL parser removes the `.` segment and
leaves a path that starts with `//`; the origin check passes because the base origin is kept, but a browser reads
`Location: //evil.example` as another host. Trace: `GET /auth/google?next=/.//evil.example` stores it in
`oauth_states.next`; after sign-in `completeOAuth` answers `location: stored.next`. `/x/..//e` and `/%2e//e` do the
same.

Fix: `auth/util.ts` also refuses a pathname that starts with `//`. Check: every input of up to four tokens from
`/ \ . .. %2e TAB e ? # @ :` after the leading slash.

### C2. Cron refused Sunday as 7 at the end of a range

Invariant (stated in the code): "7 also means Sunday".

Counterexample: `0 9 * * 5-7` and `0 9 * * fri-sun` threw "out of range". The 7 was folded to 0 before the range
check, so `5-0` had `from > to`.

Fix: weekdays parse on 0..7 and fold 7 into 0 after expanding; a named range ending on `sun` ends on 7. Check: every
`a-b/step` with `0 <= a <= b <= 7`, `1 <= step <= 8`, stays within 0..6.

### C3. Cron accepted values that are not numbers

Counterexample: `0 , * * *` parsed as hour 0, `0 1e1 * * *` as hour 10, `0x1` as 1, because `Number("")` is 0 and
`Number` reads exponents and hex.

Fix: a value is a name or digits only.

### C4. A daily schedule skipped the day the clocks jump at midnight

Invariant (stated): "a time the clocks skip fires once just after the jump".

Counterexample: Chile starts daylight saving on Sunday 2026-09-06, 00:00 (-04) becoming 01:00 (-03) at 04:00 UTC.
`nextFire("0 0 * * *", "America/Santiago", 2026-09-05T12:00Z)` returned 2026-09-07T03:00Z, so the 6th never ran.
The gap check required `t.day === before.day`, and the jump crosses midnight.

Fix: the gap is measured in wall-clock minutes from a full wall-clock date (year included), so a jump across
midnight is a gap and a fall-back is never one. The skipped minutes are rebuilt from that date, so their day and
weekday are right. Checks: the Chile case; a year of firings in four zones (New York, London, Santiago, Lord Howe's
30-minute shift) never repeats a wall-clock minute; random UTC schedules match a minute-by-minute oracle.

### C5. A usage cap could be saved as 0 or Infinity

Invariant (stated): "only positive, finite numbers".

Counterexample: `capLimits({ dailyUsd: 0.004 })` gave `{ dailyUsd: 0 }` (the cap silently does nothing: `statesOf`
skips a falsy limit), `{ dailyTokens: 0.4 }` gave 0, and `{ dailyUsd: 1e307 }` gave `Infinity`, which JSON stores as
`null`. The check ran before rounding.

Fix: checked after rounding.

### C6. A leap-day schedule never ran

`nextFire` looked 366 days ahead. From 2026-12-06, `0 9 29 2 *` next fires on 2028-02-29, 450 days out, so it returned
`undefined`; `nextScheduledAt` dropped the trigger and the routine was never scheduled. `missedSince` also answered
false after an outage longer than 366 days.

Fix: it looks eight years and a day ahead, the longest gap between two 29 Februaries (2096 to 2104). Checks: from
2026-12-06 it finds 2028-02-29, and from 2096-03-01 it finds 2104-02-29.

### C7. A schedule that never fires blocked the event loop

`* * 31 2 *` (31 February) was accepted at save, since `parseCron` only parsed. Each `nextFire` then walked every
minute of a year: about 0.8 s of CPU on the API's event loop, measured.

Fix:
- `parseCron` refuses a schedule whose day of the month must match when no month in it has that day ("never fires").
  It doesn't refuse one where a weekday can match instead.
- `nextFire` skips days that cannot match. It jumps to three hours before the day ends, then goes by hours, so no
  shift of the clocks can carry a jump into the next day.

A rare yearly schedule in New York now takes about 35 ms. Checks: every one of the 12 x 31 month and day pairs is
refused exactly when that month cannot have that day. The UTC oracle covers restricted months and stepped days over
the full eight years.

### C8. A refund took back more credit than the payment gave

Top-up credit is `floor((paid - fee) / 1.1)`; a refund took back `floor(refunded / 1.1)`. A $5.00 top-up with a $0.45
fee gave 413 credits; a full refund took 454, leaving the owner at -41. Only top-up charges reach this path: an
invoice's charge carries no account in its metadata, so `charge.refunded` for a plan invoice is ignored.

Fix: `billingChanges` reads the charge's `amount` and recomputes what that payment credited, from the same fee lookup
the checkout used. `applyBilling` then takes back `floor(credited * min(total, amount) / amount)`, so a refund takes
back the refunded share of what was credited, never more (P3). An event without the charge's amount fetches the
charge from Stripe; there is no fallback rate. Checks: on 200 random payments the refund carries exactly the
checkout's credit. Against Postgres, a $5 top-up refunded half then in full, then replayed, ends at 0
(`apps/api/test/billing.test.ts`).

### C9. "Five wrong tries per hour" held per window, not per sliding hour

The try counter resets when a code is sent after its window (`window_start`) is an hour old. Five tries at W+59 min and
a new code at W+60 min allow five more: ten tries in about two minutes. The bound that holds is at most five compares
per window, with windows starting at least an hour apart. At one in a million per guess this is harmless.

Fix: the comment in `auth/email-code.ts` now states that bound. A sliding hour would need a time stored per try, for
no gain in safety.

### C10. Redaction missed a secret followed by word characters

The token patterns ended on `\b`. `AKIA…xyz`, `4111 1111 1111 1111password` and `AIza…` with more letters after them
were left in place. `ghp_…_old` was worse: the greedy match backtracked to nothing, because `_` is a word character
outside the token's alphabet.

Fix: the trailing boundary is gone. The leading `\b` stays, so `task-management-…` is not read as an `sk-` key. Check:
random mixes in which text runs straight on from a secret (`_old`, `password: `) have every secret removed, and
redacting such a mix again changes nothing.

Cards have two more rules, so that ids keep their digits. Hex digits up to the end of the word mean the number is part
of an id, so `4242 4242 4242 4242Dec` is kept, because `Dec` is all hex. An unbroken number right after a digit and a
dot reads like a decimal, and a token right after another secret has no word boundary before it. Both are found once the
secret before them is gone, so a text in which something was removed is read a second time. Of three such secrets in a
row, the last can stay until the text is redacted again. A private key is looked for only in the first reading: in the
second, two unrelated lines left close together could look like its two ends.

In a text that is JSON, a line break is the two characters `\n`, so its `n` stood right before a secret at the start of
a line and hid it. The same goes for `\u53f7` and other escapes, and for the last character of a terminal's `ESC [`
sequences, such as the `m` that ends a colour. A token, a card, a link with a login or a word like `password:` may now
start right after any of them. Not known are other notations, such as `\033[31m` written out, and a terminal's escapes
without the `[`, such as `ESC 7`, `ESC M` or `ESC ( B`, and the one-byte U+009B.

A label may be bold or italic in Markdown, as in `**Password:** hunter2` or `**Password**: hunter2`. The stars that
close it belong to the label. Before, they were taken for the value, and the password after them stayed. After the colon
only one or two stars with a space behind them count, so the masked value in `password:*** next` is still a value, and
`***Secret:*** hunter2` is not known. Nor are names in backticks (`` `password`: x ``) and in the cells of a table.
The same holds for a longer name such as `**DB_PASSWORD:** hunter2` or `**STRIPE_KEY**=sk_abc`. A value in backticks
after a longer name, as in ``*API_TOKEN:* `hunter2` ``, stays, as it did before.

For the same reason a value ran on to the next space, over the end of its line, and could take the next label with it:
in `password: one\nsecret: two three`, `two` stayed. A value without quotes now ends before the next label, so each
label removes its own value, and one that starts with a label is empty: the `password:` line above `token: abc` in YAML.
A name such as `DB_PASSWORD` does not end it: a value that runs into one, as in `password: one\nDB_PASSWORD: two`, takes
that name and its value with it, and so on up to the next label.
After a line break, written or escaped, the start of a longer name stays too, as in `X-Api-Key:`. A value also ends at
the double quote that closes the string it stands in, followed by a comma, a colon, a closing bracket or the end.
Otherwise a value runs to the next space. A value in quotes ends at its closing quote, unless a label stands right
before that quote and a value right after it: then the quote opens that label's own value.

Which quote closes a string is worked out from the start of the line. One reader keeps every string that is open, of
both kinds of quote, with the number of backslashes each kind has inside it. So JSON in JSON, a Python dict in a JSON
log and JSON in a Python string all end where they should. An apostrophe in a word opens and closes nothing.

What follows the quote that closes a string is kept: `say "password: a",b"` keeps `b"`, and
`"password: a",total:b"` keeps `total:b`. The one exception is a
label that ends a string with a bare word or number after the comma: in `["Password:",123]` the number is removed. A
value in a link's query runs up to `&`, a space, a quote, `<`, `>` or the next label. It runs over a backslash, except
one before a quote and an escaped line break with a label on its line, and over a label with its value inside the link,
as in `?key=a:secret:b&page=2`. The next parameter is found after `&amp;` and
`\u0026` too.

A label may also be a key: in `{"password":"hunter2"}` the value is removed and its quotes stay, at any depth of
quoting, and `'password': "it's"` counts too. A value that was cut off ends at the first of these: the end of the
string around it, the next label, a quote that opens another string, `...` or `…` with a space, line break or quote
after it, the end of its line. A number becomes `"[redacted]"`; `null`, `true`, an empty text, a list and an object stay
as they are. So does a key joined to more letters or to `_`, such as `my_password` or `tokens`, and the key `PWD`, which
is a folder in a list of environment variables. After a hyphen, a dot or a space the label counts: `X-Api-Key`, and also
`max-token` and `forgot-password`. At most 32 open strings are remembered, the outermost and the latest 31: a page full
of stray quotes would otherwise take seconds to read.

A name joined with `_`, such as `DB_PASSWORD=`, `{"refresh_token": "…"}` or `STRIPE_KEY:`, is read by a second, simpler
pass (`redact-longer.ts`) after everything above, so it can only remove more. It knows names that end in password,
passwd, passcode, pwd, secret, token or key, with a number after it or not, and `PGPASSWORD` and `SECRET_KEY_BASE`. The
value is the text in quotes, or what stands up to the next space, and never the next line: an empty `OPENAI_API_KEY=` in
a list of settings takes nothing. In a link it ends at the next parameter. Without quotes it also ends before a `,`,
`;`, `&` or `|` that the next such name follows, as in `DB_PASSWORD=a;STRIPE_KEY="b"`; `DB_PASSWORD=p&w` goes whole. So
the end of a password that runs into such a name, as the `b` in `DB_PASSWORD=a&b_key=c`, is read as part of that name
and stays. Kept are:

- a `key` or `token` after a harmless word, such as `primary_key`, `public_key`, `next_page_token` or a plain
  `hash_key` or `page_token`, but not `FACEBOOK_PAGE_TOKEN`;
- `true`, `null` and types such as `string`, `$NAME`, `${NAME}`, `$1`, `process.env.NAME`, `os.environ['NAME']`,
  `{{ name }}`, a field with such a name (`s.storage_key`), `your-key` and `<your-token>`;
- lists and objects after a name in quotes, and comparisons with `==`.

A value in quotes never goes past the end of the string that it stands in, so JSON in JSON stays valid. One in
apostrophes therefore ends at the first double quote. One whose quote is never closed runs over the line breaks written
in its JSON string, up to the next quote of its kind or the end of that string. When that is the quote before the value
of a next name, that value stays. A quote after a name and its `=` can also be the end of the string that they stand in,
as in `["DB_PASSWORD=","PORT=1"]` and `{"prompt":"Enter 'STRIPE_KEY':","n":1}`. The value is then empty. This holds when
the reading above says that the quote closes an open string, and JSON goes on after it. So `DB_PASSWORD="],x"` in a file
of settings is a password and is removed. Code after such a string (`"DB_PASSWORD=" + value`) is taken for the value and
lost.

Whether such a quote closes a string is read twice: as above, and once more with the strings given up at a line break
written inside the string they stand in, as the lines of a file read into one JSON string. The value is empty only when
both readings say so, so the second reading can only remove more. A quote that opened a string on an earlier line of
the file, as in `# the 27" screen`, then no longer hides a password further down. What it does not do: a stray quote on
the same line still turns the reading around, so `The 27" monitor config: {"env":["DB_PASSWORD=","PORT=1"]}` loses its
comma, as does JSON after an apostrophe that opens and never closes (`the '90s`). In a text that is not JSON, a string
in quotes that runs over lines (`x = "a` and `b" DB_PASSWORD="},Y"` on the next) ends at the first line break, so the
password after it that starts like JSON stays, as before. Both ways we found to keep the comma also kept more
passwords of that kind.

A `#` before a name starts a link's fragment only right after a character of a link. In `#DB_PASSWORD=a&b`, a setting
that is commented out, the value runs to the next space.

A harmless name with another word, such as `s3_key` or `storage_key`, loses its value. Names joined by capitals
(`dbPassword`), `DB_PASS`, a value of several words without quotes and one on the line after its name are not known. In
a text that is JSON, a plain `password: one` still runs on to the next space, over `\nDB_PASSWORD:`, and then the value
of that one stays.

The check that refuses a skill (`holdsSecret`) does not use this second pass: a skill that says
`export OPENAI_API_KEY=sk_test` is a normal skill. Notes and a routine's items are refused by both.

### C11. Cron's day rule differed from Vixie cron for stepped wildcards

`dayOr` was true when both day fields differed from `*`, so `0 0 */2 * 1` meant every second day or Monday. Vixie cron,
which most cron documentation describes, treats a field starting with `*` as unrestricted and requires both to match.

Fix: `dayOr` holds only when neither field starts with `*`. A stored routine with a stepped day and a weekday now fires
on days that satisfy both. Check: the UTC oracle carries its own copy of the rule.

## Proved

### P1. A signed token of one kind never verifies as another

Signed texts are `<label>:<payload>`. The labels are `ticket`, `coding-run`, `screen`, `panel`, `slack` and
`email-code`: none contains `:`, and they are pairwise distinct. The label is therefore the text before the first
`:`, so `(label, payload) -> text` is injective. A MAC that verifies under label A is a MAC on a text that no
verifier for label B ever asks about. Accepting it as B would take an HMAC-SHA-256 forgery. Each verifier checks the
signature before parsing anything; `verifyTicket` checks it before reading the database. Check: run, screen and
panel tokens cross-verified against every other verifier and against `verifyTicket` with a database that throws if
reached.

### P2. A refund never cancels a grant, and grants apply once

Grant keys are `topup:`, `trial:`, `invoice:`, `seed:`, `evals:` and `live:`; refund keys are
`refund:<charge>:<total>`. They are disjoint by prefix, and `credit_grants` is unique on `(account_id, key)`. So
`ON CONFLICT DO NOTHING` drops only a replay of the same change. `grantCredits` returns false and adds nothing on
a replay.

### P3. Refunds on a charge take back exactly the refunded share of its credit, never more

`applyBilling` reads `refunded[charge]` (call it `a`) under `FOR UPDATE` on the billing doc (`updateDoc`). For a
reported total `T`:

- If `T <= a`, nothing happens.
- Otherwise it sets `a := T` and revokes `share(T) - share(a)`, keyed by `T`. Here
  `share(t) = floor(credited * min(t, amount) / amount)`, which is non-decreasing in `t` and at most `credited`.

Over any order of deliveries, replays included, the applied totals form an increasing sequence `a0 = 0 < T1 < … <
Tk = max T`. The revocations telescope to `share(Tk) <= credited`. A retry of the same step finds `T <= a` and does
nothing, and the revoke key holds `T`, so a partly applied step is not applied twice. Every refund change carries the
charge's `amount` and `credited`, so the cap holds for every event (C8).

### P4. Reservations keep within credits and within the spending limit

`state()` locks the account's `balances` row (`FOR UPDATE`) before every change, so one account's changes run one
after the other. Let `R` be the sum of open reservations, `C` the credits, `S` this month's spend and `L` the limit.

- `reserve` adds `c` only when `C - R >= c` and `S + R + c <= L`. Afterwards `C - R >= 0` and `S + R <= L`.
- `settle` locks the reservation and acts only while it is `open`, so settling twice changes nothing. It charges
  `u = min(c, ceil(units) * cost) <= c`, so `C - R` changes by `c - u >= 0` and `S + R` by `u - c <= 0`.
- A new month sets `S := 0`, which only lowers `S + R`.

So, without `revokeCredits` (allowed to go negative, by design) and without the owner lowering `L` below
`S + R`, `C - R >= 0` and `S + R <= L` always hold. `reservedCents` has no account filter; row-level security on
`reservations` supplies it.

### P5. Email codes are uniform and work once

Uniform: `4_294_000_000 = 4294 * 10^6 <= 2^32`. Rejection sampling keeps `v` uniform on `[0, 4294 * 10^6)`, so
`v mod 10^6` is uniform.

Single use: the matching row is removed with `DELETE … WHERE code_hash = $2`, and a sign-in happens only when that
delete hit one row. Of concurrent verifies, only one can delete it.

Bounded tries: the try is counted in the same `UPDATE … WHERE attempts < 5 RETURNING` that hands out the hash, so
each compare uses one of the window's five.

### P6. Cap periods contain `now`

`day = Date.UTC(y, m, d) <= now < day + 86_400_000 = dayEnd`, since UTC has no daylight saving and JavaScript time
has no leap seconds. `month = Date.UTC(y, m, 1) <= day`, and `monthEnd = Date.UTC(y, m + 1, 1)` (December rolls over
to January), so `dayEnd <= monthEnd` and a month is 28 to 31 days. Check: 2,000 instants from 1970 to 2100, the
year's last millisecond and 29 February included.

### P7. The blocking cap is the reached cap that resets last

`blockingCap` folds the list, keeping a reached state whose `resetsAt` is strictly greater than the one kept so far.
By induction, it returns `undefined` when no state is reached, and otherwise the first reached state with the largest
`resetsAt`. Check: 500 random lists.

### P8. A reached cap always shows as close

`reached` means `spent >= limit`, and `statesOf` only builds states with `limit > 0`. So `spent / limit >= 1`,
`percent = min(999, round(>= 100)) >= 100 >= 80`, and `warn` is true.

### P9. `nextFire` moves forward and finds the first firing

The scan starts at `floor(after / 1 min) * 1 min + 1 min > after` and only increases, so a result is minute-aligned,
later than `after`, and at most eight years and a day on. Hour skips jump to minute 59 of an hour that cannot match, so they pass
over no matching minute. Day skips stop three hours before the day ends, and a clock shift is under three hours, so
they too stay within a day that cannot match. Minimality in UTC is checked against a brute-force oracle on 60 random schedules.
Across daylight-saving changes, see C4. `missedSince` follows from minimality, within the eight-year horizon (C6).

### P10. Standing grants are monotone in use

`withinGrant` is false without a target or for an unlisted tool. It is false when either count is at its limit, and
lowering a count never turns true into false. Check: every combination of 5 patterns, 6 targets, 4 x 4 limits and
4 x 4 counts.

### P11. Webhook filter values are bounded

`leaves` adds at most one value per call, and only after finding fewer than 300 stored. It stops descending at depth
8. So a body gives at most 300 values, none deeper than eight path segments. Check: 200 random nested bodies.

### P12. Authenticator keys decode exactly

The base32 decoder shifts 5 bits into a 32-bit buffer and takes a byte whenever 8 bits are buffered. Only the lowest
`bits + 5 <= 12` bits are read, so the 32-bit truncation drops nothing used. Lengths are limited to those with no
partial character (`length mod 8` in {0, 2, 4, 5, 7}). Check: random keys of every length from 10 to 160 bytes,
encoded by a reference encoder, decode to the same bytes. The codes match RFC 6238's vectors (`authenticator.test.ts`).

### P13. Redaction removes every known shape

The order is fixed patterns, query values, URL passwords, card numbers (Luhn), labelled values, then values of longer
names joined with `_`. Each replaces a match with `[redacted]`, which none of the patterns matches again, except the
labelled, query, URL-password and longer-name forms, which match their own output and rewrite it unchanged. In a text
that cuts off inside quotes, a second pass can still add the missing quote after `[redacted]`. Check: 3,000 random
mixes of the shapes with text between them, every secret removed and, for these mixes, `redact(redact(x)) = redact(x)`;
and 3,000 random JSON documents, up to three deep in one another, whose strings end in a longer name with or without
quotes of its own, all still JSON at every depth.
A token, a label or a link with a login must
start on a word boundary or right after an escape, and a card after an escape or anything but a letter or digit; text
may follow a token or a card directly. C10 names what is kept. A caller that refuses a text with a secret in it, such as
the one that saves a skill, also refuses `printf 'user: %s\npassword: %s'` and `{"password": "<yours>"}`.

### P14. Expired or malformed signed tokens are refused

Every verifier compares with `expiresAt > now` (or `x > now`). A missing or non-numeric expiry makes that `false`.

### P15. One account per handle, one data key per account

`handles` is keyed by `handle`, and the claim is `INSERT … ON CONFLICT DO NOTHING` followed by a read. Two accounts
racing for the same handle both read the one row that won. `accountDataKey` stores with `ON CONFLICT DO NOTHING` and
re-reads, so two processes creating a key at once both unwrap the first one stored.
