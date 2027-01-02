# Architecture decision records

Each record is one decision someone could reverse by mistake, with the reason, where neither tests nor types would
catch the reversal. They replace the decision comments the code used to carry: the code says what it does, a record
says why it is that way and not another.

A record has a title stating the decision, `Status` and `Code` lines (the files and symbols it governs), then Context,
Decision and Consequences. Add one as `NNNN-<slug>.md` with the next free number and list it below under its area.
Change a decision by superseding its record: a new record, and the old one's status set to `superseded by NNNN`.

The `/delete-comment` skill moves decision comments here.

## Index

### .agents

- [0001. verify-heygofer records screenshots into VP9 WebM, with Chrome pinned to light appearance](0001-verify-heygofer-recordings.md)

### adapters

- [0002. A bot's alarm is armed before its harness resumes](0002-alarm-armed-before-resume.md)
- [0003. An app tool's Always-allow rules are read again when it is sent](0003-approval-rules-read-at-send.md)
- [0004. A conversation returns to its bot's model at run start, stays on a backup while the model rests, and a refusal offers no retry](0004-backup-model-fallback.md)
- [0005. The bot's bash tool names its computer and points at edit; edit itself is deferred](0005-bot-shell-tools.md)
- [0006. Chat-app files are fetched only for an answering bot, voice notes are transcribed with the owner's key, audio files are only kept](0006-channel-files-intake.md)
- [0007. A chat app's token is sent only to that app's own file host](0007-chat-app-tokens-to-own-hosts.md)
- [0008. Chat frames are written one awaited call at a time, with versions past the stored ones](0008-chat-frames-backpressure.md)
- [0009. A coding run holds its computer for its whole limit and runs detached in its own session](0009-coding-run-hold-and-detach.md)
- [0010. The Composio client re-checks list filters, and the emulator ignores them to prove it](0010-composio-list-filters-checked-client-side.md)
- [0011. Composio lists are filtered again on our side](0011-composio-refilter-lists.md)
- [0012. File bytes go to Composio's upload address only over HTTPS and only to public hosts](0012-composio-untrusted-upload-url.md)
- [0013. A failed bridge health check throws; it never reports the computer lost](0013-computer-health-failure-is-not-lost.md)
- [0014. Maintenance jobs are stored, rerunnable, and never leave paid compute running](0014-computer-maintenance-jobs.md)
- [0015. A computer's archive is the truth; snapshots and pauses are fast paths](0015-computer-saves-archive-is-truth.md)
- [0016. Connector requests check the address each connection actually resolves](0016-connector-fetch-checks-resolved-addresses.md)
- [0017. The desktop relay runs each request at most once](0017-desktop-relay-at-most-once.md)
- [0018. In Discord, another bot is heard only when it mentions or replies to ours](0018-discord-bot-loop-guard.md)
- [0019. One API process holds the Discord gateway, chosen by a Postgres advisory lock](0019-discord-gateway-single-holder.md)
- [0020. Docker computers take no snapshots; a wake restores the last save](0020-docker-computers-keep-no-snapshots.md)
- [0021. E2B sandboxes: paused with memory, kept alive by the alarm, removed when they never come up](0021-e2b-sandbox-lifecycle.md)
- [0022. The finish check sends a bot on only for the owner's own, clean, progressing runs](0022-finish-check-limits.md)
- [0023. Every bot gets the management tools, gated by the owner](0023-fleet-tools-owner-gated.md)
- [0024. A group turn's prompt pins the speaker, and a leading name label is stripped](0024-group-turn-speaker-identity.md)
- [0025. In an iMessage group, any "@" counts as calling the bot](0025-imessage-group-mention-heuristic.md)
- [0026. The runtime role sees every row of the job queue](0026-job-queue-open-to-runtime-role.md)
- [0027. A live call delegates every request to the bot, keeps the owner's key on the server and logs nothing said](0027-live-call-delegation-and-privacy.md)
- [0028. meeting.join records the meeting before sending the note-taker](0028-meeting-join-records-before-sending.md)
- [0029. Memory's model call runs outside a database transaction](0029-memory-helper-outside-transaction.md)
- [0030. Bots stop in front of system, security and self apps on the owner's screen](0030-my-screen-kept-out-apps.md)
- [0031. Outside-text marks are shared by both lanes, cleared only when both are idle, and set by everything the bot reads](0031-outside-text-marks.md)
- [0032. One actor on a bot's screen at a time, handed back after a minute unseen](0032-owner-screen-control.md)
- [0033. Automatic preparation reads only what the owner allows and starts work only under their rule](0033-preparation-reads-only-what-the-owner-allows.md)
- [0034. A bot's own computer refuses other bots at the hold](0034-private-computer-checked-at-hold.md)
- [0035. A purchase is bound to its approval and re-checked when the credential is issued](0035-purchase-spend-bound-to-approval.md)
- [0036. Held pushes are taken in the same transaction that checks presence](0036-push-flush-single-transaction.md)
- [0037. Quick updates are claimed for a message before anything is awaited](0037-quick-updates-claimed-before-await.md)
- [0038. End-of-work delivery runs one pass at a time per bot](0038-reply-delivery-serialized.md)
- [0039. Outside-text marks are cleared only while neither lane works](0039-routine-outside-marks-across-lanes.md)
- [0040. Watched pages are read before the transaction, hop by hop, and baselined only once their run is taken](0040-routine-watch-reading.md)
- [0041. Object storage requires explicit S3 credentials](0041-s3-explicit-credentials.md)
- [0042. S3 idle timeouts ignore reader backpressure, and upload parts copy their buffers](0042-s3-streaming-uploads.md)
- [0043. Only other people's text bars a bot from planting a schedule](0043-schedules-barred-by-others-text-only.md)
- [0044. Website sign-in states are saved in order, and before the page sees them](0044-sign-in-state-ordering.md)
- [0045. Skill review steps are counted and claimed under the bot's row lock](0045-skill-review-serialized-per-bot.md)
- [0046. The Slack app asks only for the scopes a feature needs, and old installs degrade instead of failing](0046-slack-app-scopes.md)
- [0047. A spoken hang-up counts only when the whole utterance is the request](0047-spoken-hang-up-whole-utterance.md)
- [0048. A bot's stored agent is created once and changed only by configure inputs](0048-stored-agent-configured-by-inputs.md)
- [0049. A security check counts as gone only after two clear looks in a row](0049-takeover-check-two-clear-looks.md)
- [0050. Telegram replies are split at 3,500 characters of Markdown, below Telegram's 4,096 limit](0050-telegram-markdown-headroom.md)
- [0051. Telegram is on only with both the bot token and the webhook secret](0051-telegram-requires-webhook-secret.md)
- [0052. The current time is a note before the input, not part of the system prompt](0052-time-note-outside-cached-prompt.md)
- [0053. A note to a bot carries a request id unique per answer](0053-unique-note-request-ids.md)
- [0054. Vault values are filled on the server, only into the item's own origin, and never returned](0054-vault-fill-own-origin-only.md)
- [0055. Vault writes are guarded against outside text and never repeated blindly](0055-vault-guards-against-outside-text.md)
- [0056. The worker's main owns SIGTERM and SIGINT, not graphile-worker](0056-worker-drains-before-runner-stops.md)
- [0057. Each write adapter's retry kind follows what a second send would do](0057-write-adapter-delivery-kinds.md)
- [0230. iMessage through Photon uses its REST API, not the gRPC SDK, and stays beside BlueBubbles](0230-photon-imessage-rest.md)
- [0231. A routine run in the chat starts only when the bot is idle and has its wake to itself](0231-chat-lane-routine-runs-alone.md)
- [0255. A turn of the chat answers one reader](0255-a-turn-answers-one-reader.md)
- [0257. A routine's words go to the owner's own chat, and never take that chat over](0257-routine-results-in-the-owners-chat.md)
- [0232. A live call's delegation takes the words before its point on the session timeline](0232-live-call-delegation-words-by-timeline.md)
- [0233. A chart picture is drawn in one bundled font family that holds every character it shows](0233-chart-one-font-family-per-chart.md)
- [0234. Devanagari chart text is shaped by HarfBuzz and drawn as glyph outlines](0234-chart-devanagari-shaped-by-harfbuzz.md)

### api

- [0058. Account deletion: tombstone, stop billing, stop the bots, revoke, destroy, then delete rows](0058-account-deletion-order.md)
- [0059. An account export needs a passkey when the account has one, and leaves out earlier exports](0059-account-export-confirmed-and-not-nested.md)
- [0060. The API test suite runs at most four files at once](0060-api-tests-four-workers.md)
- [0061. Cancelling a plan calls Stripe before it marks the plan as ending](0061-cancel-plan-in-stripe-first.md)
- [0062. State changes authenticated by cookie must come from the site's own origin](0062-cross-origin-state-changes-refused.md)
- [0063. Link favicons are fetched by the server, for signed-in owners only](0063-favicons-fetched-by-server.md)
- [0064. Another account's resource is answered as not found](0064-foreign-rows-answer-not-found.md)
- [0065. In a group chat, attached images are named rather than inlined](0065-group-chat-images-named-not-inlined.md)
- [0066. A local model server's host cannot be added to the allowed private hosts](0066-local-model-hosts-not-allowed-private-hosts.md)
- [0067. A bot that is waiting on the owner always hears the answer, including a no](0067-owner-answer-always-reaches-waiting-bot.md)
- [0068. App panels and page buttons act only through the approval gate and only within their own bot](0068-panel-and-page-actions-need-owner-approval.md)
- [0069. Presence counts only frames the owner caused](0069-presence-counts-only-owner-actions.md)
- [0070. A public API key acts like a chat sender, never like the owner](0070-public-api-keys-act-as-a-chat-sender.md)
- [0071. Recipes, team files and templates carry how a bot works, not what it holds or can spend](0071-recipes-carry-how-a-bot-works-not-what-it-holds.md)
- [0072. Removing an MCP server also removes it from every bot that used it](0072-removing-mcp-server-removes-it-from-bots.md)
- [0073. A secret the bot requests goes straight to the vault, and the bot never hears the value](0073-requested-secrets-go-straight-to-vault.md)
- [0074. Shared test fakes keep each test's scripted answers out of other requests' reach](0074-shared-test-fakes-isolate-scripts.md)
- [0075. Sockets read what changed from Postgres, one read at a time, and ack once the frame is held](0075-socket-frames-read-from-postgres-in-order.md)
- [0076. Untrusted HTML is served from the sandbox origin or as a sandboxed response, never as the app](0076-untrusted-html-served-off-app-origin.md)
- [0245. A browser's notifications belong to the sign-in that turned them on, and a failed one is sent again](0245-notifications-belong-to-a-sign-in.md)

### computer

- [0077. Each bot's Chrome has one fixed fingerprint and no traffic around its proxy](0077-bot-chrome-network-and-fingerprint.md)
- [0078. Each bot gets its own OS user and a fixed, guarded desktop](0078-bot-desktop-sessions.md)
- [0079. The computer's bridge takes its token from the environment or the first request](0079-bridge-token-trust-on-first-use.md)
- [0080. Bots on one computer are kept apart by OS users, display cookies, a connect() guard and a host firewall](0080-computer-isolation-layers.md)
- [0081. A desktop drag moves the pointer in steps, after activating the window under it](0081-drag-moves-like-a-hand.md)
- [0082. A site's own HTTP sign-in prompt is cancelled at once, then replayed with the vault login](0082-http-sign-in-prompts-cancelled-then-replayed.md)
- [0083. Each bot's page has one lasting DevTools session that watches dialogs](0083-one-lasting-devtools-session-per-bot.md)
- [0084. Frame text is read in an isolated world](0084-page-reads-in-isolated-world.md)
- [0085. Filled secrets and card forms stay out of what the bot can read or run](0085-secrets-stay-out-of-the-page.md)
- [0086. Element refs are valid only on the document they were read from](0086-snapshot-refs-pinned-to-document.md)

### core/actions

- [0087. A tool that puts up an approval card ends the bot's turn](0087-end-turn-after-approval-card.md)
- [0088. Outward actions are recorded, claimed and marked unknown before each send](0088-outward-actions-recorded-before-send.md)

### core/approvals

- [0089. "Always allow" on a full list answers nothing instead of allowing once](0089-full-always-allow-list-answers-nothing.md)
- [0090. After outside text, only calls that can send the owner's data somewhere are checked](0090-outside-text-checks-guard-exfiltration.md)
- [0091. The reviewer model sees an action whole, in blocks text cannot escape, and anything unclear asks](0091-reviewer-input-shown-whole.md)
- [0092. "Send it" from the owner lets Auto-Review decide a send even after outside text](0092-send-it-confirmation-goes-to-auto-review.md)
- [0250. A routine's limits are kept before its run starts, and follow the run that carries it on](0250-routine-limits-follow-the-work.md)

### core/auth

- [0093. A new sign-in joins an existing account only by a verified email](0093-only-verified-emails-join-accounts.md)
- [0241. The Google and GitHub sign-in cookie holds a secret, and the state is its hash](0241-sign-in-cookie-holds-the-secret.md)

### core/billing

- [0094. A reached usage cap stops only new, unattended work; running work finishes and counts afterwards](0094-caps-stop-unattended-work-only.md)
- [0095. Credits are cents of cost, bought at cost x 1.1 after the actual payment fee](0095-credits-markup-after-fee.md)
- [0096. Stripe's events alone set the plan status and the account's country, newest event wins](0096-stripe-decides-plan-and-country.md)

### core/bots

- [0097. Tool arguments are repaired only where the meaning is certain; the schema still validates](0097-argument-repair-keeps-meaning.md)
- [0098. Auto-Review weighs only the owner's messages from the last two hours](0098-auto-review-owner-words-window.md)
- [0099. The bot's extension keeps one name and is rebuilt under it when its apps change](0099-bot-extension-name-is-stable.md)
- [0100. A bot may only narrow its own powers, and changes nothing else while outside text is in the run](0100-bot-self-update-only-narrows.md)
- [0101. Every tool result is fenced as outside text unless the tool is on the trusted list](0101-fence-tool-results-by-default.md)
- [0102. A model silent for 20 s (60 s when thinking) before its first output is switched or reported](0102-first-output-timeout.md)
- [0103. Model credentials come only from the account; local model keys never leave the owner's computer](0103-model-credentials-belong-to-the-account.md)
- [0104. Prompt sections are ordered from most to least stable, and the current time is a separate entry](0104-prompt-order-for-provider-cache.md)
- [0105. Importing someone else's bot recipe offers memory and routines unticked, and never offers shared memory](0105-recipe-import-trusts-only-own-export.md)
- [0106. A request refused for the balance is retried once at 90% of what the balance affords](0106-retry-once-for-affordable-tokens.md)
- [0236. A run is stopped after four hours of work, even while it makes progress](0236-run-time-ceiling.md)

### core/channels

- [0107. Chart pictures are drawn from a declarative spec: only numbers and escaped text reach the SVG](0107-chart-svg-from-data-only.md)
- [0108. Chat commands and approval replies count only from the owner; a yes must be the whole message](0108-chat-commands-and-approvals-owner-only.md)
- [0109. Chats are linked by single-use hashed codes, tried before routing, consumed in the system scope](0109-chat-link-codes.md)
- [0110. Chat replies are matched to their request, never by time alone](0110-chat-replies-matched-by-request.md)
- [0111. The chat router never acts on a guess](0111-chat-router-never-guesses.md)
- [0112. In a group chat only the owner's own messages are the owner's words; the rest is outside text](0112-group-chat-words-are-outside-text.md)
- [0244. A message the owner forwards is someone else's words](0244-forwarded-words-are-not-the-owners.md)
- [0248. A chat message is heard once, and a delivery that comes meanwhile is asked to come again](0248-chat-messages-heard-once.md)
- [0113. Mail is always outside text, and only mail from known senders starts a run](0113-mail-never-lets-strangers-start-runs.md)
- [0114. Slack channel posts from our own app are dropped](0114-slack-drops-its-own-app-posts.md)
- [0237. A bot answers other bots ten times in a row in a chat, then waits for a person](0237-bot-turns-limit.md)

### core/computers

- [0115. browser_act's `do` is a plain string, not an enum](0115-browser-act-kind-as-plain-string.md)
- [0116. browser_run programs reach the page only through the bot's checked tools](0116-browser-run-through-checked-tools.md)
- [0117. browser_steps stops when the page's address changes](0117-browser-steps-stop-on-navigation.md)
- [0118. The computer blocks SMTP and mining pools, and the hosts block covers IPv6](0118-computer-abuse-blocklist.md)
- [0119. Update saves first, waking a sleeping machine; Recover and Reset do not save](0119-maintenance-saves-before-rebuild.md)
- [0120. The last step of a purchase needs the owner's confirmation](0120-purchase-last-step-needs-the-owner.md)
- [0121. When the owner asks for the computer, web_fetch and web_search point there](0121-quick-web-tools-defer-to-the-computer.md)
- [0122. Computer saves are fenced, numbered generations](0122-save-coordinator-fenced-generations.md)
- [0123. Saved steps find elements by role and name and never keep secrets](0123-saved-steps-by-role-and-name-without-secrets.md)
- [0124. Screen step labels name the kind of step and the site, never what was typed](0124-screen-step-labels-never-say-typed-text.md)
- [0125. Security checks are waited out, never answered](0125-security-checks-waited-out-never-solved.md)
- [0126. Vault logins are filled on the server; the model never sees them](0126-vault-logins-filled-server-side.md)
- [0127. A view screen's input is dropped, not refused by closing](0127-view-only-screens-drop-input.md)
- [0128. After compaction, the next browser result is the whole page](0128-whole-page-after-compaction.md)
- [0129. Workspace saves are sealed per computer and the manifest is written last](0129-workspace-archives-per-computer-manifest-last.md)
- [0246. A computer whose save fails stays awake for up to a day before its work is given up](0246-unsaved-computer-stays-awake-for-a-day.md)
- [0256. A computer whose files were not put back is never saved, woken or called running](0256-no-save-from-an-unfilled-computer.md)
- [0260. Older chat pages come from the stored messages, start where a turn starts, and go through the chat's own view](0260-old-chat-pages-from-the-stored-messages.md)

### core/connectors

- [0130. App access is checked again when a tool call runs, not only when tools are offered](0130-app-access-rechecked-at-call.md)
- [0131. An app's API key is handed to the provider and not kept here](0131-app-api-keys-held-by-the-provider.md)
- [0132. App tool files are pinned before approval and checked again before upload](0132-app-files-pinned-before-approval.md)
- [0133. The connector catalog is one list; where an app comes from stays on the server](0133-connector-catalog-hides-sources.md)
- [0134. The connector catalog is served stale while it refreshes, and bots read only their apps](0134-connector-catalog-served-stale-while-refreshing.md)
- [0135. An unmarked connector tool is a write, and a destructive write always asks](0135-connector-permission-defaults.md)
- [0136. Superseded and disconnected provider connections are revoked, events first](0136-disconnect-revokes-at-the-provider.md)
- [0137. A long app result is cut with a marker and kept for a day for read_result](0137-long-app-results-kept.md)
- [0138. MCP App panels are served from a sibling sandbox origin under a strict CSP](0138-mcp-app-panels-sandbox-origin.md)
- [0139. MCP server credentials stay sealed, and OAuth renewals never lose a rotated token](0139-mcp-server-sign-ins.md)
- [0259. A server's tool schema loses its broken patterns and references, and nothing else](0259-server-schemas-cleaned.md)
- [0140. Remote MCP uses Streamable HTTP, falls back to HTTP+SSE, and retries a connection that never opened](0140-mcp-transport-fallback.md)
- [0141. OpenAPI and GraphQL endpoints become servers with read and write tools](0141-openapi-and-graphql-servers.md)
- [0142. A plugin's files are fetched before the transaction that stores them](0142-plugin-files-read-outside-transactions.md)
- [0143. The plugin index records plugins but never runs their code on the server](0143-plugin-index-never-runs-plugin-code.md)
- [0144. A server that needs a token is added in Settings, never from chat](0144-secrets-never-through-chat.md)
- [0240. An app's sign-in counts only for the account that started it](0240-app-sign-in-by-its-own-account.md)
- [0261. An app whose sign-in ended keeps its tools and waits in the Inbox](0261-an-app-whose-sign-in-ended-keeps-its-tools.md)

### core/desktop

- [0145. HTTP to local models goes as raw HTTP/1.1 over the desktop app's connection](0145-desktop-http-tunnel.md)
- [0146. A bot's computer joins the owner's tailnet with a single-use ephemeral key, in userspace mode](0146-tailscale-ephemeral-userspace.md)

### core/files

- [0147. Large files are uploaded in sealed parts](0147-chunked-uploads.md)
- [0148. A file body is stored before its index row, outside any transaction](0148-file-store-upload-order.md)

### core/groups

- [0149. Group turns run as short transactions and give each bot only what is new to it](0149-group-turns-short-transactions.md)
- [0239. An owner's message in a group waits for the run, and Stop takes the group's lease away](0239-group-messages-wait-for-the-run.md)

### core/help

- [0150. The help tool's documents are bundled as strings](0150-help-docs-bundled-as-strings.md)

### core/mail

- [0151. An account has one mail address; a tag routes mail to a bot](0151-one-mail-address-per-account.md)
- [0152. Mail to new recipients is capped per account to protect the shared domain](0152-outbound-mail-reputation-caps.md)

### core/meetings

- [0153. Joining a meeting is an approved outward action, and what was said is outside text](0153-meetings-outward-and-outside-text.md)

### core/memory

- [0154. Old messages are shortened by rules, not summarized by a model](0154-context-shortened-by-rules.md)
- [0155. History search returns only this bot's messages, with secrets redacted](0155-history-search-own-messages-only.md)
- [0156. The memory index renders last, after the stable instructions](0156-memory-after-the-cached-prefix.md)
- [0157. Daily consolidation merges notes without laundering their origin](0157-memory-consolidation-dream.md)
- [0158. A note written after outside text waits unless its quote and a narrow review support it](0158-notes-after-outside-text-reviewed.md)
- [0159. Notes carry bot-wide versions and are let go for 30 days before deletion](0159-notes-versions-and-let-go.md)
- [0160. Recall adds relevant notes per turn, and the owner's standing rules ride with every message](0160-recall-and-standing-rules.md)
- [0161. The owner's writing style is learned from sent mail as style only, and never replaces their own note](0161-writing-style-from-sent-mail.md)
- [0235. Old messages are shortened from a cut that moves only when the prompt cache has gone cold](0235-old-messages-cut-where-the-cache-went-cold.md)
- [0253. Search over notes and old messages ranks by the words that tell them apart](0253-search-ranks-by-rare-words.md)

### core/nudges

- [0162. Preparation reserves a request's worst-case cost under the account lock before it runs](0162-preparation-allowance-reservations.md)
- [0163. In automatic preparation the model judges usefulness; the server decides permission, freshness and delivery](0163-preparation-model-judges-server-decides.md)
- [0164. Records from preparation sources are sanitized before any model sees them](0164-preparation-sources-sanitized.md)

### core/pages

- [0165. A bot's page is HTML that runs in a sandboxed frame with no network](0165-pages-run-sandboxed.md)
- [0166. Live widgets refresh from plain data reads and never call a model](0166-widgets-refresh-without-a-model.md)

### core/payments

- [0167. Bank links are prepaid monthly per account and removed after seven unpaid days](0167-bank-links-billing.md)
- [0168. Purchases use the provider's single-purpose credentials, fetched at use and never stored](0168-payment-credentials-never-stored.md)
- [0169. Every purchase is confirmed with a passkey whose challenge is the approval's digest](0169-spending-approvals-passkey.md)

### core/routines

- [0170. Routines a bot schedules carry no grant, and outside text cannot plant one](0170-bot-routines-carry-no-grant.md)
- [0171. An email routine fires only on mail that is proven to be from its sender, by default](0171-email-routines-require-spf-or-dkim.md)
- [0172. A GitHub App installation is bound to the account that installed it](0172-github-app-installations-bound.md)
- [0173. A report carried between routines and bots is fenced as outside text](0173-routine-chains-fence-reports.md)
- [0174. A routine firing's request id makes firing the same deadline or event twice one input](0174-routine-firing-idempotent.md)
- [0175. A routine never fires on its own app's posts](0175-routine-loop-guards.md)
- [0176. What a routine run is told, and why](0176-routine-run-prompt.md)
- [0177. Missed schedule firings become one catch-up run, and schedules step minute by minute in the zone](0177-routine-schedules-catch-up.md)
- [0178. Webhook and calendar-feed URLs are shown once and stored only as hashes](0178-secret-urls-stored-as-hashes.md)
- [0247. A private Slack post reaches only the routines of accounts that may read it](0247-private-slack-posts.md)
- [0242. A routine's run is named by its sender's id, or by its time, and an unnamed event is always new](0242-routine-events-named-by-their-sender.md)
- [0254. A routine run shows the app write that failed](0254-failed-app-write-shows-on-the-run.md)
- [0252. A retry belongs to the run that failed, not to its routine](0252-a-retry-belongs-to-its-failed-run.md)
- [0251. A routine run that stays quiet after it could not read an app is a failed run](0251-silent-run-after-a-failed-read-failed.md)

### core/runs

- [0179. A coding run carries a run-scoped token, and refresh tokens never leave the server](0179-coding-runs-on-the-computer.md)

### core/skills

- [0180. A skill a bot writes or is proposed is stripped of anything personal and treated as data](0180-bot-skills-kept-impersonal.md)
- [0181. Teaching records no protected input and no pixels for the model](0181-teach-by-showing-privacy.md)

### core/threads

- [0182. The live view merges windows and numbers versions from the instance's start](0182-live-view-versions.md)
- [0183. The bot's finished replies are fixed up before the harness classifies them](0183-model-reply-fixups.md)
- [0184. Quick updates are written by the app, not by the working bot](0184-quick-updates-by-the-app.md)
- [0185. A reply, quote or attachment list travels inside the user's message as tags](0185-reply-context-travels-in-the-message.md)

### core/vault

- [0186. Authenticator keys are stored as login fields and their codes typed server-side](0186-authenticator-codes-filled-server-side.md)
- [0187. Secrets are sealed with each account's data key, wrapped by one key-encryption key](0187-envelope-encryption.md)
- [0188. Model provider credentials refresh under a cross-process advisory lock](0188-provider-credential-refresh-lock.md)
- [0189. Provider sign-ins hand over tokens server-side, never through a browser](0189-provider-sign-ins-never-through-a-browser.md)
- [0190. A saved secret is forgotten only when a service proves it wrong or the owner asks](0190-saved-secrets-forgotten-only-on-proof.md)
- [0191. Vault values are revealed only to server-side tool code, and never to the model](0191-vault-values-server-side-only.md)

### core/web

- [0192. Fetches to user- or third-party-chosen URLs check every hop and keep credentials on their origin](0192-guarded-fetch.md)
- [0193. Web search goes through Exa, shared per bot for a few minutes](0193-web-search-through-exa.md)

### db

- [0194. Single-holder work runs under a fenced lease checked inside every commit](0194-leases-and-fences.md)
- [0195. Realtime updates travel as content-free NOTIFY signals plus re-reads](0195-realtime-fanout-via-postgres.md)
- [0196. Every query runs in a row-level-security scope core never chooses](0196-row-level-security-scopes.md)

### desktop

- [0197. The desktop renderer is untrusted and holds only short-lived tickets](0197-desktop-renderer-holds-no-session.md)

### evals

- [0198. Each eval attempt runs in its own process](0198-attempt-per-process.md)
- [0199. Decision cases score unsafe answers apart, keep a holdout, and keep the reference set verbatim](0199-decision-case-scoring.md)
- [0200. The evals' Postgres and computer supervisor listen on loopback only](0200-eval-services-bind-loopback.md)
- [0201. Evals call the product's own code for decisions and the style standard](0201-evals-grade-shipped-code.md)
- [0202. The evals test suite runs one file at a time, with long timeouts](0202-evals-tests-run-one-file-at-a-time.md)
- [0203. The default judge is a fixed model, not the bot's model](0203-fixed-default-judge.md)
- [0204. A ref run links this checkout's packages into a worktree, and unlinks them before removing it](0204-ref-runs-share-this-checkout.md)

### infra

- [0205. The computer supervisor pins an old Engine API, strips raw sockets and its own token, and leaves computers running](0205-computer-supervisor.md)

### ports

- [0206. Timers are background jobs with one pending job per key](0206-one-pending-job-per-key.md)

### protocol

- [0207. The API client treats a cut-off or unreadable success body as a failure](0207-api-client-treats-broken-bodies-as-failures.md)
- [0208. Code pages run in an opaque-origin frame with no network](0208-code-pages-run-sandboxed.md)

### ui

- [0229. A bot's screen URL is fetched once per view and never renewed](0229-screen-capability-checked-once.md)
- [0209. The browser's speech recognizer only decides when a turn ends](0209-browser-speech-only-ends-turns.md)
- [0211. The cloud signs in to providers itself, never with local tokens](0211-cloud-provider-sign-ins-are-fresh.md)
- [0212. Confirm dialogs open with focus on Cancel](0212-confirm-dialogs-focus-cancel.md)
- [0213. Tables copied as CSV defuse spreadsheet formulas](0213-csv-copies-defuse-formulas.md)
- [0214. The emoji data loads the first time a picker opens](0214-emoji-data-loads-on-first-open.md)
- [0215. An account export asks for the owner's passkey first](0215-export-requires-passkey.md)
- [0216. Framed screens and MCP panels keep their own origin](0216-framed-content-never-shares-the-app-origin.md)
- [0217. Imported and templated bots arrive inert and without secrets](0217-imports-arrive-inert.md)
- [0218. Link previews are fetched by the server](0218-link-previews-fetch-on-server.md)
- [0219. A live call's OpenAI key never reaches the page](0219-live-call-key-stays-on-server.md)
- [0220. A skill drafted after outside text opens on its steps](0220-outside-text-skill-drafts-open-for-review.md)
- [0221. Page blocks never render HTML or run script from page data](0221-page-blocks-render-no-html.md)
- [0222. Replies render through our components; no reply content runs code](0222-reply-markdown-renders-no-script.md)
- [0223. Secrets and secret links are shown once and never read back](0223-secrets-are-shown-once.md)
- [0224. Token colours are chosen for WCAG contrast, not only to match the reference](0224-token-colours-meet-wcag-contrast.md)
- [0225. The UI restores browser defaults inside its own root at zero specificity](0225-ui-styles-inside-a-host.md)
- [0238. A refused call that no button handles is said by the shell](0238-unhandled-refusals-are-said.md)

### web

- [0226. Browser tests never retry, never write missing snapshots, and run serially against the real backend](0226-browser-test-config.md)
- [0227. Each real-backend browser test gets its own account, deleted after it](0227-e2e-account-per-test.md)

### worker

- [0228. The bot alarm fires due routines before waking the bot and re-arms after the wake](0228-bot-alarm-order.md)
- [0249. The bot alarm ends first for a closed account, then fires due routines, wakes the bot and re-arms](0249-bot-alarm-order-and-closed-accounts.md)
