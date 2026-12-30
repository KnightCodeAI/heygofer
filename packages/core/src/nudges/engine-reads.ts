import { jsonbText, storedText } from "@heygofer/protocol";
import { latestOwnerWords } from "../bots/bots.ts";
import { redactSecrets } from "../memory/redact.ts";
import {
	CHECK_INTERVAL,
	EVENT_LENGTH,
	EVENT_LIMIT,
	FRESHNESS,
	HEARTBEAT,
	MINUTE,
	PAGE_INTERVAL,
	READ_LIMIT,
	SCREEN_BYTES,
	SOURCE_CHECKPOINT,
	SOURCE_TIMEOUT,
	backoff,
	failedSources,
	interval,
	issuedReads,
	releaseCheck,
} from "./engine-shared.ts";
import type { EngineDeps, Observation, Row } from "./engine.ts";
import { type Evidence, parseSnapshot, parseSourceRead } from "./schema.ts";
import { ownerTimes, preparationState } from "./settings.ts";
import {
	ObservationCursorExpired,
	type ObservationQuery,
	type ObservationSource,
	SourceReadFailed,
} from "./sources.ts";
import type { Sql } from "@heygofer/ports";
import type { PreparedWork, SourceCoverage } from "@heygofer/protocol";

export function engineReads(deps: EngineDeps) {
	const { database, accountId, botId } = deps;
	const inAccount = <T>(work: (sql: Sql) => Promise<T>) =>
		database.account(accountId, async (sql) => {
			await lock(sql);
			return work(sql);
		});
	const inCheck = <T>(checkId: string, work: (sql: Sql) => Promise<T>) =>
		inAccount(async (sql) => {
			const { rows } = await sql.query<{ status: string }>(
				"SELECT status FROM nudge_checks WHERE id = $1 AND bot_id = $2",
				[checkId, botId],
			);
			if (rows[0]?.status !== "running") throw new Error("This check is no longer running.");
			return work(sql);
		});
	async function lock(sql: Sql) {
		await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`nudges:${botId}`]);
	}
	const state = () => database.account(accountId, (sql) => preparationState(sql, accountId));
	async function catalog(signal = AbortSignal.timeout(SOURCE_TIMEOUT), tokens = false): Promise<ObservationSource[]> {
		signal.throwIfAborted();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				deps.observations.sources({ tokens }),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("The source catalog timed out. Its state is unknown.")),
						SOURCE_TIMEOUT,
					);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	const toWork = (row: Row): PreparedWork => ({
		id: row.id,
		botId,
		matterKey: row.proposal.matterKey,
		category: row.proposal.category,
		title: row.proposal.title,
		summary: row.proposal.summary,
		benefit: row.proposal.benefit,
		delayCost: row.proposal.delayCost,
		draft: row.proposal.draft,
		unknowns: row.proposal.unknowns,
		sources: row.sources.map(({ revision: _, ...source }) => source),
		state: row.state,
		impact: row.proposal.impact,
		deadline: row.proposal.deadline,
		nextCheck: row.next_check?.toISOString() ?? null,
		snoozedUntil: row.snoozed_until?.toISOString() ?? null,
		notifiedAt: row.notified_at?.toISOString() ?? null,
		feedback: row.feedback,
		updatedAt: row.updated_at.toISOString(),
	});
	async function list(filter?: { id?: string; query?: string }, signal?: AbortSignal): Promise<PreparedWork[]> {
		const sources = await catalog(signal);
		return database.account(accountId, async (sql) =>
			(
				await sql.query<Row>(
					`SELECT * FROM nudge_matters WHERE bot_id=$1 AND ($2::text IS NULL OR id=$2) AND ($3::text IS NULL OR strpos(lower(proposal->>'title'),lower($3))>0)
					AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(sources) s WHERE NOT EXISTS(
					  SELECT 1 FROM jsonb_array_elements($5::jsonb) a WHERE a->>'id'=s->>'sourceId' AND a->>'revision'=s->>'revision'))
					ORDER BY (state IN ('open','offered')) DESC,updated_at DESC LIMIT $4`,
					[
						botId,
						filter?.id ?? null,
						filter?.query ?? null,
						filter ? 3 : 100,
						JSON.stringify(sources.map(({ id, revision }) => ({ id, revision }))),
					],
				)
			).rows.map(toWork),
		);
	}
	async function index(signal?: AbortSignal) {
		return (await list(undefined, signal))
			.filter((work) => work.state === "open" || work.state === "offered" || work.feedback)
			.slice(0, 30)
			.map(({ draft: _draft, benefit: _benefit, delayCost: _delay, unknowns: _unknowns, ...work }) => work);
	}
	async function prepared(input: { id?: string; query?: string }, signal?: AbortSignal) {
		if (!input.id && !input.query) return index(signal);
		return list(input, signal);
	}
	async function read(
		checkId: string,
		raw: unknown,
		signal: AbortSignal,
		options: { expectedPolicy?: string; saving?: boolean; assessmentPolicy?: string } = {},
	): Promise<Observation> {
		const parsed = parseSourceRead(raw);
		const prefs = await state();
		if (options.expectedPolicy && prefs.policy !== options.expectedPolicy)
			throw new Error("The monitoring rules changed. Start a new assessment.");
		if (prefs.paused) throw new Error("Preparation is paused.");
		const descriptor = (await catalog(signal)).find((item) => item.id === parsed.sourceId && item.readable);
		const sourceKey = JSON.stringify([parsed.sourceId, descriptor?.revision]);
		const previousFailure = failedSources.get(checkId)?.get(sourceKey);
		if (previousFailure)
			throw new Error(
				`This source failed during this check: ${previousFailure} Its state is unknown. Wait for its next scheduled check instead of reading it again now.`,
			);
		if (!options.saving) {
			const count = (issuedReads.get(checkId) ?? 0) + 1;
			if (count > READ_LIMIT)
				throw new Error(
					"This source check has reached its read limit. Save prepared work with the source references already read, or finish this check.",
				);
			issuedReads.set(checkId, count);
		}
		if (!descriptor) throw new Error("This source has no read-only reader.");
		const byTools = "query" in parsed || "tool" in parsed;
		if (Boolean(descriptor.tools) !== byTools)
			throw new Error(
				descriptor.tools
					? "Read this source through its own tools: search them with query, then read one with tool and args."
					: "Read this source by record ids, or without them for recent records.",
			);
		const writeSource = <T>(write: (sql: Sql) => Promise<T>) =>
			inCheck(checkId, async (sql) => {
				if (
					!(await catalog(signal)).some(
						(source) => source.id === descriptor.id && source.revision === descriptor.revision && source.readable,
					)
				)
					throw new Error("The source changed before its state could be saved.");
				return write(sql);
			});
		const progress = await database.account(
			accountId,
			async (sql) =>
				(
					await sql.query<{
						revision: string;
						scan_policy: string | null;
						cursor: string | null;
						scan_token: string | null;
						scan_signal: string | null;
						inspected_signal: string;
						signal_version: string;
						scan_started: Date | null;
						scan_since: Date | null;
						complete_at: Date | null;
						claimed_token: string | null;
						events: { signal: number; summary: string }[];
					}>("SELECT * FROM nudge_sources WHERE bot_id=$1 AND source_id=$2", [botId, descriptor.id])
				).rows[0],
		);
		const scope = prefs.policy;
		const scan = progress?.revision === descriptor.revision && progress.scan_policy === scope ? progress : undefined;
		const knownToken = descriptor.changeToken ?? progress?.claimed_token ?? null;
		const scanToken = scan?.cursor ? (scan.scan_token ?? null) : knownToken;
		const scanSignal = scan?.cursor
			? Number(scan.scan_signal ?? scan.inspected_signal ?? 0)
			: Number(progress?.signal_version ?? 0);
		let input: ObservationQuery & { sourceId: string } = { ...parsed };
		const ids = "ids" in parsed ? parsed.ids : undefined;
		if (!ids) {
			input = {
				sourceId: parsed.sourceId,
				...("query" in parsed ? { query: parsed.query } : {}),
				...("tool" in parsed ? { tool: parsed.tool, ...(parsed.args ? { args: parsed.args } : {}) } : {}),
				asOf: scan?.scan_started?.toISOString() ?? new Date().toISOString(),
				...(scan?.cursor ? { cursor: scan.cursor } : {}),
				...(scan?.cursor
					? scan.scan_since
						? { since: scan.scan_since.toISOString() }
						: {}
					: scan?.complete_at
						? { since: new Date(scan.complete_at.getTime() - MINUTE).toISOString() }
						: {}),
			};
		}
		const markCoverage = (status: "unavailable" | "blocked") =>
			writeSource((sql) =>
				sql.query(
					`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,status,revision,policy) VALUES($1,$2,$3,$4,$5,$6,$7)
					ON CONFLICT(bot_id,source_id) DO UPDATE SET status=EXCLUDED.status,policy=EXCLUDED.policy,
					failures=CASE WHEN EXCLUDED.status='unavailable' THEN nudge_sources.failures+1 ELSE nudge_sources.failures END,
					next_poll=CASE WHEN EXCLUDED.status='unavailable' THEN ${backoff("nudge_sources.failures")} ELSE nudge_sources.next_poll END`,
					[accountId, botId, descriptor.id, descriptor.label, status, descriptor.revision, scope],
				),
			);
		let result: unknown;
		const readStarted = Date.now();
		try {
			result = await deps.observations.read(input, AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT)]));
			signal.throwIfAborted();
		} catch (error) {
			if ((error as { refused?: boolean } | undefined)?.refused) throw error;
			const status =
				error instanceof SourceReadFailed
					? error.status
					: ((error as { status?: number; statusCode?: number } | undefined)?.status ??
						(error as { statusCode?: number } | undefined)?.statusCode);
			if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
				const failed = failedSources.get(checkId) ?? new Map<string, string>();
				failed.set(
					sourceKey,
					redactSecrets(`HTTP ${status}: ${error instanceof Error ? error.message : String(error)}`),
				);
				failedSources.set(checkId, failed);
			}
			if (error instanceof ObservationCursorExpired)
				await writeSource((sql) =>
					sql.query(
						"UPDATE nudge_sources SET cursor=NULL,scan_since=NULL,scan_started=NULL WHERE bot_id=$1 AND source_id=$2 AND revision=$3",
						[botId, descriptor.id, descriptor.revision],
					),
				);
			await markCoverage((error as { blocked?: boolean } | undefined)?.blocked ? "blocked" : "unavailable").catch(
				() => {},
			);
			throw error;
		}
		const snapshot = parseSnapshot(result);
		if (!snapshot) {
			await markCoverage("unavailable");
			throw new Error("The source returned an invalid observation result. Its state is unknown.");
		}
		const checkedAt = new Date(snapshot.checkedAt).getTime();
		const age = Date.now() - checkedAt;
		if (checkedAt < readStarted - 1000 || age > FRESHNESS || age < -5000) {
			await markCoverage("unavailable");
			throw new Error("This saved read is stale. Read the source again.");
		}
		if (JSON.stringify(snapshot).length > 200_000)
			throw new Error("The source result is too large. Read fewer records.");
		const current = (await catalog(signal)).find(
			(item) =>
				item.id === descriptor.id &&
				item.label === descriptor.label &&
				item.revision === descriptor.revision &&
				item.readable,
		);
		if (!current) throw new Error("The source changed during its check.");
		const ownerDismissedMatters = await writeSource(async (sql) => {
			signal.throwIfAborted();
			if ((await preparationState(sql, accountId)).policy !== prefs.policy)
				throw new Error("The monitoring rules changed. Start a new source check.");
			await sql.query(
				`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,checked_at,status,revision) VALUES($1,$2,$3,$4,$5,'ready',$6)
				ON CONFLICT(bot_id,source_id) DO UPDATE SET label=EXCLUDED.label,checked_at=EXCLUDED.checked_at,status='ready',revision=EXCLUDED.revision,
				cursor=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.cursor END,
				scan_since=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_since END,
				scan_started=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_started END,
				complete_at=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.complete_at END,
				change_token=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.change_token END,
				scan_policy=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_policy END,
				scan_check=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_check END,
				scan_checkpoint=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_checkpoint END`,
				[accountId, botId, descriptor.id, descriptor.label, snapshot.checkedAt, descriptor.revision],
			);
			if (input.query || input.tool)
				await sql.query(
					`UPDATE nudge_sources SET reads=CASE WHEN reads_check=$3 THEN reads ELSE '[]'::jsonb END || jsonb_build_array($4::jsonb),reads_check=$3
					WHERE bot_id=$1 AND source_id=$2`,
					[
						botId,
						descriptor.id,
						checkId,
						jsonbText(input.query ? { query: input.query } : { tool: input.tool, args: input.args ?? {} }),
					],
				);
			if (!ids) {
				await sql.query(
					`UPDATE nudge_sources SET scan_checkpoint=${SOURCE_CHECKPOINT},scan_check=$3
					WHERE bot_id=$1 AND source_id=$2 AND scan_check IS DISTINCT FROM $3`,
					[botId, descriptor.id, checkId],
				);
				await sql.query(
					`UPDATE nudge_sources SET cursor=$3,scan_since=CASE WHEN $3::text IS NOT NULL THEN $4::timestamptz ELSE NULL END,
					scan_started=CASE WHEN $3::text IS NOT NULL THEN $5::timestamptz ELSE NULL END,
					complete_at=CASE WHEN $3::text IS NULL THEN $5::timestamptz ELSE complete_at END,scan_token=$6,scan_signal=$7,
					next_poll=$8,scan_policy=$9,policy=$9 WHERE bot_id=$1 AND source_id=$2`,
					[
						botId,
						descriptor.id,
						snapshot.nextCursor ?? null,
						input.since ?? null,
						input.asOf ?? null,
						scanToken,
						scanSignal,
						new Date(
							Date.now() + (snapshot.nextCursor ? PAGE_INTERVAL : (descriptor.pollIntervalMs ?? CHECK_INTERVAL)),
						).toISOString(),
						scope,
					],
				);
				if (!snapshot.nextCursor)
					await sql.query(
						`UPDATE nudge_sources SET change_token=$3,inspected_signal=GREATEST(inspected_signal,$4),failures=0,
						events=(SELECT COALESCE(jsonb_agg(e),'[]'::jsonb) FROM jsonb_array_elements(events) e WHERE (e->>'signal')::bigint>GREATEST(inspected_signal,$4)),
						next_poll=CASE WHEN signal_version>$4 OR $5::text IS DISTINCT FROM $3::text THEN clock_timestamp() ELSE next_poll END
						WHERE bot_id=$1 AND source_id=$2`,
						[botId, descriptor.id, scanToken, scanSignal, current.changeToken ?? knownToken],
					);
			}
			await sql.query("DELETE FROM nudge_evidence WHERE bot_id=$1 AND source_id=$2 AND source_revision<>$3", [
				botId,
				descriptor.id,
				descriptor.revision,
			]);
			for (const record of snapshot.records)
				await sql.query(
					`INSERT INTO nudge_evidence(account_id,bot_id,source_id,resource_id,version,available,url,check_id,checked_at,source_revision,retry_after,attempts,screen_policy)
					VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $6::boolean IS NULL THEN clock_timestamp()+${interval(CHECK_INTERVAL)} END,CASE WHEN $6::boolean IS NULL THEN 1 ELSE 0 END,$11)
					ON CONFLICT(bot_id,source_id,resource_id) DO UPDATE SET version=EXCLUDED.version,available=EXCLUDED.available,url=EXCLUDED.url,
					check_id=EXCLUDED.check_id,checked_at=EXCLUDED.checked_at,source_revision=EXCLUDED.source_revision,
					screen_policy=COALESCE($11::text,CASE WHEN nudge_evidence.check_id=EXCLUDED.check_id AND nudge_evidence.version=EXCLUDED.version AND nudge_evidence.source_revision=EXCLUDED.source_revision THEN nudge_evidence.screen_policy END),
					retry_after=CASE WHEN EXCLUDED.available IS NULL THEN ${backoff("nudge_evidence.attempts")} END,
					attempts=CASE WHEN EXCLUDED.available IS NULL THEN nudge_evidence.attempts+1 ELSE 0 END`,
					[
						accountId,
						botId,
						descriptor.id,
						record.id,
						record.version,
						record.error ? null : record.available,
						record.url ?? null,
						checkId,
						snapshot.checkedAt,
						descriptor.revision,
						options.assessmentPolicy ?? null,
					],
				);
			return (
				await sql.query<{ matter_key: string; primary_record: { sourceId: string; id: string }; sources: Evidence[] }>(
					`SELECT matter_key,primary_record,sources FROM (
					  SELECT proposal->>'matterKey' AS matter_key,proposal->'primary' AS primary_record,sources,updated_at
					  FROM nudge_matters WHERE bot_id=$1 AND state='dismissed'
					  UNION ALL SELECT matter_key,primary_record,sources,updated_at FROM nudge_closures WHERE bot_id=$1 AND state='dismissed'
					) i WHERE primary_record->>'sourceId'=$2 AND primary_record->>'id'=ANY(SELECT jsonb_array_elements_text($4::jsonb))
					  AND sources @> jsonb_build_array(jsonb_build_object('sourceId',$2::text,'revision',$3::text))
					ORDER BY updated_at DESC LIMIT 20`,
					[botId, descriptor.id, descriptor.revision, jsonbText(snapshot.records.map(({ id }) => id))],
				)
			).rows.map((row) => ({
				matterKey: row.matter_key,
				primary: { sourceId: row.primary_record.sourceId, id: row.primary_record.id },
				sources: row.sources.map(({ sourceId, id, version }) => ({ sourceId, id, version })),
			}));
		});
		await deps.changed();
		return {
			...snapshot,
			events: ids
				? []
				: (progress?.events ?? [])
						.filter((event) => event.signal > Number(progress?.inspected_signal ?? 0) && event.signal <= scanSignal)
						.map(({ summary }) => summary),
			ownerDismissedMatters,
			remainingReads: Math.max(0, READ_LIMIT - (issuedReads.get(checkId) ?? 0)),
			ownerTimeZone: prefs.timeZone,
			ownerTimes: ownerTimes(snapshot.records, prefs.timeZone),
			records: snapshot.records.map((record) => ({
				...record,
				sourceId: descriptor.id,
				label: descriptor.label,
				checkedAt: snapshot.checkedAt,
			})),
		};
	}
	async function evidence(sql: Sql, references: readonly Evidence[], checkId: string, action: "save" | "resolve") {
		const result: Row["sources"] = [];
		for (const ref of references) {
			const row = (
				await sql.query<{
					source_revision: string;
					revision: string;
					source_status: string;
					check_id: string;
					version: string;
					fresh: boolean;
					available: boolean | null;
					label: string;
					url: string | null;
					checked_at: Date;
				}>(
					`SELECT e.*,s.label,s.revision,s.status AS source_status,e.checked_at>clock_timestamp()-${interval(FRESHNESS)} AS fresh
					FROM nudge_evidence e JOIN nudge_sources s ON s.bot_id=e.bot_id AND s.source_id=e.source_id
					WHERE e.bot_id=$1 AND e.source_id=$2 AND e.resource_id=$3`,
					[botId, ref.sourceId, ref.id],
				)
			).rows[0];
			const reason = !row
				? "the evidence is missing"
				: row.source_revision !== row.revision
					? "the source connection changed"
					: row.source_status !== "ready"
						? "the source is not ready"
						: row.check_id !== checkId
							? "the evidence belongs to an earlier check"
							: row.version !== ref.version
								? "the record version changed"
								: !row.fresh
									? "the read is more than two minutes old"
									: undefined;
			if (reason || !row)
				throw new Error(`Read source ${ref.sourceId} record ${ref.id} again before saving: ${reason}.`);
			if (row.available === null)
				throw new Error(
					`Source ${ref.sourceId} record ${ref.id} could not be checked. It cannot support preparation or resolution.`,
				);
			if (action === "save" && !row.available)
				throw new Error(`Source ${ref.sourceId} record ${ref.id} is no longer available.`);
			result.push({
				...ref,
				label: row.label,
				revision: row.revision,
				...(row.url ? { url: row.url } : {}),
				checkedAt: row.checked_at.toISOString(),
			});
		}
		return result;
	}
	async function needsReview(input: object, signal: AbortSignal): Promise<boolean> {
		if (!deps.attention || Buffer.byteLength(JSON.stringify(input)) > SCREEN_BYTES) return true;
		try {
			return await deps.attention(input, signal);
		} catch {
			signal.throwIfAborted();
			return true;
		}
	}
	async function signal(sourceId: string, summary?: string): Promise<boolean> {
		const descriptor = (await catalog()).find((source) => source.id === sourceId);
		if (!descriptor) return false;
		await inAccount((sql) =>
			sql.query(
				`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,status,revision,signal_version,next_poll,events)
				VALUES($1,$2,$3,$4,'pending',$5,1,clock_timestamp(),CASE WHEN $6::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('signal',1,'summary',$6::text)) END)
				ON CONFLICT(bot_id,source_id) DO UPDATE SET signal_version=nudge_sources.signal_version+1,next_poll=clock_timestamp(),revision=EXCLUDED.revision,
				events=(SELECT COALESCE(jsonb_agg(e ORDER BY i),'[]'::jsonb) FROM (
				  SELECT e,i FROM jsonb_array_elements(
				    CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.events ELSE '[]'::jsonb END ||
				    CASE WHEN $6::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('signal',nudge_sources.signal_version+1,'summary',$6::text)) END
				  ) WITH ORDINALITY AS a(e,i) ORDER BY i DESC LIMIT ${EVENT_LIMIT}) kept),
				cursor=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.cursor ELSE NULL END,
				complete_at=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.complete_at ELSE NULL END,
				scan_policy=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_policy ELSE NULL END,
				scan_check=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_check ELSE NULL END,
				scan_checkpoint=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_checkpoint ELSE NULL END,
				status=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.status ELSE 'pending' END,
				policy=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.policy ELSE NULL END,
				scan_started=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_started ELSE NULL END`,
				[
					accountId,
					botId,
					sourceId,
					descriptor.label,
					descriptor.revision,
					summary === undefined ? null : storedText(summary.slice(0, EVENT_LENGTH)),
				],
			),
		);
		return true;
	}
	async function nextWake(): Promise<Date> {
		return new Date(Date.now() + HEARTBEAT);
	}
	async function finishCheck(checkId: string, status: "succeeded" | "failed"): Promise<void> {
		releaseCheck(checkId);
		await inAccount((sql) =>
			sql.query("UPDATE nudge_checks SET status=$3,finished_at=now() WHERE id=$1 AND bot_id=$2 AND status='running'", [
				checkId,
				botId,
				status,
			]),
		);
	}
	async function runningCheck(): Promise<{ id: string; policy: string } | undefined> {
		return database.account(
			accountId,
			async (sql) =>
				(
					await sql.query<{ id: string; policy: string }>(
						"SELECT id,policy FROM nudge_checks WHERE bot_id=$1 AND status='running' ORDER BY created_at DESC LIMIT 1",
						[botId],
					)
				).rows[0],
		);
	}
	async function view(): Promise<{ items: PreparedWork[]; coverage: SourceCoverage[] }> {
		const [prefs, sources, items] = await Promise.all([state(), catalog(), list()]);
		const coverage = await database.account(accountId, (sql) =>
			sql.query<{
				source_id: string;
				revision: string;
				status: SourceCoverage["status"];
				cursor: string | null;
				unreadable_records: number;
			}>(
				`SELECT s.*,(SELECT count(*)::int FROM nudge_evidence e WHERE e.bot_id=s.bot_id AND e.source_id=s.source_id
				  AND e.source_revision=s.revision AND e.available IS NULL) AS unreadable_records FROM nudge_sources s WHERE bot_id=$1`,
				[botId],
			),
		);
		return {
			items,
			coverage: sources.map((descriptor) => {
				const saved = coverage.rows.find((row) => row.source_id === descriptor.id);
				return {
					sourceId: descriptor.id,
					label: descriptor.label,
					status: prefs.paused
						? "paused"
						: saved?.revision === descriptor.revision &&
							  saved.status === "ready" &&
							  (saved.cursor || saved.unreadable_records)
							? "partial"
							: saved?.revision === descriptor.revision
								? saved.status
								: descriptor.readable
									? "pending"
									: "unavailable",
				};
			}),
		};
	}
	async function control(
		id: string,
		input: { action: "dismiss" | "handled" | "useful" | "not_useful" } | { action: "snooze"; minutes: number },
	): Promise<PreparedWork> {
		const saved = await inAccount(async (sql) => {
			const stateAfter = input.action === "dismiss" ? "dismissed" : input.action === "handled" ? "resolved" : null;
			const row = (
				await sql.query<Row>(
					`UPDATE nudge_matters SET state=COALESCE($3,state),feedback=COALESCE($4,feedback),
					snoozed_until=CASE WHEN $5::integer IS NOT NULL THEN now()+$5*interval '1 minute' ELSE snoozed_until END,
					next_check=CASE WHEN $3::text IS NOT NULL THEN NULL WHEN $5::integer IS NOT NULL THEN now()+$5*interval '1 minute' ELSE next_check END,
					pending_delivery=CASE WHEN $3::text IS NOT NULL THEN NULL ELSE pending_delivery END,
					updated_at=now() WHERE id=$1 AND bot_id=$2 RETURNING *`,
					[
						id,
						botId,
						stateAfter,
						input.action === "useful" || input.action === "not_useful" ? input.action : null,
						input.action === "snooze" ? input.minutes : null,
					],
				)
			).rows[0];
			if (!row) throw new Error("This prepared work is unavailable.");
			if (stateAfter && row.entry_id) await deps.settleCard?.(sql, row.entry_id, stateAfter);
			return toWork(row);
		});
		await deps.changed();
		return saved;
	}
	async function forgetSource(sourceId: string): Promise<void> {
		await inAccount(async (sql) => {
			for (const table of ["nudge_matters", "nudge_closures"])
				await sql.query(
					`DELETE FROM ${table} WHERE bot_id=$1 AND EXISTS(SELECT 1 FROM jsonb_array_elements(sources) s WHERE s->>'sourceId'=$2)`,
					[botId, sourceId],
				);
			for (const table of ["nudge_evidence", "nudge_sources"])
				await sql.query(`DELETE FROM ${table} WHERE bot_id=$1 AND source_id=$2`, [botId, sourceId]);
		});
		await deps.changed();
	}
	async function context(signal?: AbortSignal) {
		const prefs = await state();
		const words = await database.account(accountId, (sql) => latestOwnerWords(sql, botId));
		const nudgedBefore = await database.account(
			accountId,
			async (sql) =>
				(await sql.query("SELECT 1 FROM nudge_matters WHERE bot_id=$1 AND notified_at IS NOT NULL LIMIT 1", [botId]))
					.rows.length > 0,
		);
		return {
			policy: prefs.policy,
			notificationRule: prefs.rule,
			ownerTimeZone: prefs.timeZone,
			...(words ? { ownerWrites: words.slice(0, 200) } : {}),
			...(nudgedBefore
				? {}
				: {
						firstNudge:
							"The owner has had no nudge yet: the summary of the first one you save ends with one short sentence, before any question, saying you will keep flagging things like this and they can tell you to stop.",
					}),
			issues: await index(signal),
			sources: (await catalog(signal)).map(({ revision: _, changeToken: _token, ...source }) => source),
		};
	}

	return {
		deps,
		database,
		accountId,
		botId,
		inAccount,
		inCheck,
		lock,
		state,
		catalog,
		toWork,
		list,
		index,
		prepared,
		read,
		evidence,
		needsReview,
		signal,
		nextWake,
		finishCheck,
		runningCheck,
		view,
		control,
		forgetSource,
		context,
	};
}

export type EngineReads = ReturnType<typeof engineReads>;
