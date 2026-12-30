import { jsonbText } from "@heygofer/protocol";
import type { EngineReads } from "./engine-reads.ts";
import {
	DEADLINE_LEAD,
	EVENT_LENGTH,
	HORIZON_DAYS,
	MINIMUM_CHECK,
	MINUTE,
	READ_LIMIT,
	RESTORED_SCAN,
	SCREEN_BYTES,
	SOURCE_CHECKPOINT,
	SOURCE_TIMEOUT,
	backoff,
	clean,
	issuedReads,
	matterKey,
} from "./engine-shared.ts";
import type { Row, SourceReadResult } from "./engine.ts";
import { type Update, parseUpdate, sourceVersions } from "./schema.ts";
import { deliveryTime, fingerprint, isQuietTime, preparationState } from "./settings.ts";
import type { PreparedWork } from "@heygofer/protocol";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export function engineChecks(ctx: EngineReads) {
	const {
		deps,
		database,
		accountId,
		botId,
		inCheck,
		state,
		catalog,
		toWork,
		index,
		prepared,
		read,
		evidence,
		needsReview,
	} = ctx;
	async function save(
		checkId: string,
		raw: unknown,
		expectedPolicy?: string,
		signal = AbortSignal.timeout(SOURCE_TIMEOUT),
	) {
		const input: Update = parseUpdate(raw);
		if (input.action === "list") return index(signal);
		if (input.action === "read") return prepared({ id: input.id }, signal);
		if (
			input.action === "save" &&
			!input.sources.some((ref) => ref.sourceId === input.primary.sourceId && ref.id === input.primary.id)
		)
			throw new Error("The primary record must be one of the cited sources.");
		const prefs = await state();
		if (expectedPolicy && prefs.policy !== expectedPolicy)
			throw new Error("The monitoring rules changed. Start a new assessment.");
		const sources = await catalog(signal);
		if (input.sources.some((ref) => !sources.some((item) => item.readable && item.id === ref.sourceId)))
			throw new Error("A source was disconnected or is unavailable.");
		for (const sourceId of new Set(input.sources.map((ref) => ref.sourceId))) {
			if (sources.find((item) => item.id === sourceId)?.tools) continue;
			const references = input.sources.filter((ref) => ref.sourceId === sourceId);
			const current = await read(checkId, { sourceId, ids: [...new Set(references.map((ref) => ref.id))] }, signal, {
				...(expectedPolicy ? { expectedPolicy } : {}),
				saving: true,
			});
			if (
				references.some(
					(ref) => !current.records.some((record) => record.id === ref.id && record.version === ref.version),
				)
			)
				return {
					status: "source_changed",
					observations: current,
					message: "Reassess the latest source before saving this result.",
				};
		}
		signal.throwIfAborted();
		let delivered: PreparedWork | undefined;
		const result = await inCheck(checkId, async (sql) => {
			const current = await preparationState(sql, accountId);
			if (current.policy !== prefs.policy) throw new Error("The monitoring rules changed. Start a new assessment.");
			if (current.paused) throw new Error("Preparation is paused.");
			const active = await catalog(signal);
			const cited = await evidence(sql, input.sources, checkId, input.action);
			if (
				cited.some(
					(source) =>
						!active.some(
							(descriptor) =>
								descriptor.readable && descriptor.id === source.sourceId && descriptor.revision === source.revision,
						),
				)
			)
				throw new Error("A source changed or was disconnected before saving.");
			if (input.action === "resolve") {
				const row = (
					await sql.query<Row>(
						`UPDATE nudge_matters SET state='resolved',next_check=NULL,pending_delivery=NULL,updated_at=now(),
						sources=(SELECT jsonb_agg(COALESCE((SELECT n FROM jsonb_array_elements($4::jsonb) n
						  WHERE n->>'sourceId'=s->>'sourceId' AND n->>'revision'=s->>'revision' AND n->>'id'=s->>'id'),s))
						  FROM jsonb_array_elements(sources) s)
						WHERE id=$1 AND bot_id=$2 AND state IN ('open','offered') AND sources @> $3::jsonb RETURNING *`,
						[
							input.id,
							botId,
							jsonbText([{ sourceId: cited[0]!.sourceId, id: cited[0]!.id, revision: cited[0]!.revision }]),
							jsonbText(cited),
						],
					)
				).rows[0];
				if (row?.entry_id) await deps.settleCard?.(sql, row.entry_id, "resolved");
				return row ? { status: "resolved", issue: toWork(row) } : { status: "unchanged" };
			}
			const primary = cited.find(
				(source) => source.sourceId === input.primary.sourceId && source.id === input.primary.id,
			)!;
			const key = matterKey(input.matterKey);
			let identity = fingerprint([primary.sourceId, primary.revision, primary.id, key]);
			let previous: Row | undefined = (
				await sql.query<Row>(
					`SELECT * FROM nudge_matters WHERE bot_id=$1
					AND proposal->'primary' @> $2::jsonb AND sources @> $3::jsonb AND proposal->>'matterKey'=$4
					ORDER BY (state IN ('open','offered')) DESC,updated_at DESC LIMIT 1 FOR UPDATE`,
					[
						botId,
						jsonbText({ sourceId: primary.sourceId, id: primary.id }),
						jsonbText([{ sourceId: primary.sourceId, revision: primary.revision, id: primary.id }]),
						key,
					],
				)
			).rows[0];
			const closed =
				previous ??
				(
					await sql.query<Pick<Row, "state" | "sources" | "identity">>(
						`SELECT state,sources,identity FROM nudge_closures WHERE bot_id=$1
						AND primary_record @> $2::jsonb AND sources @> $3::jsonb AND matter_key=$4 ORDER BY updated_at DESC LIMIT 1`,
						[
							botId,
							jsonbText({ sourceId: primary.sourceId, id: primary.id }),
							jsonbText([{ sourceId: primary.sourceId, revision: primary.revision, id: primary.id }]),
							key,
						],
					)
				).rows[0];
			if (closed?.state === "resolved" || closed?.state === "dismissed") {
				const changed =
					(input.materialChange === "condition_changed" ||
						(closed.state === "dismissed" && input.materialChange === "new_option")) &&
					closed.sources.some((old) =>
						cited.some(
							(source) => source.sourceId === old.sourceId && source.id === old.id && source.version !== old.version,
						),
					);
				if (!changed) return { status: closed.state, ...(previous ? { issue: toWork(previous) } : {}) };
				identity = fingerprint([identity, closed.identity, sourceVersions(cited)]);
				previous = undefined;
			}
			const now = Date.now();
			const deadline = input.deadline ? new Date(input.deadline).getTime() : null;
			const requested = input.nextCheck ? new Date(input.nextCheck).getTime() : null;
			if (deadline !== null && deadline <= now)
				throw new Error("This deadline has passed. Reassess whether the result is still useful.");
			if (requested !== null && (requested <= now || requested > now + HORIZON_DAYS * 1440 * MINUTE))
				throw new Error(`The next check must be within the next ${HORIZON_DAYS} days.`);
			const nextCheck =
				requested !== null
					? new Date(Math.min(Math.max(requested, now + MINIMUM_CHECK), deadline ?? Number.POSITIVE_INFINITY))
					: deadline !== null && !previous?.notified_at && deadline - DEADLINE_LEAD > now + MINIMUM_CHECK
						? new Date(deadline - DEADLINE_LEAD)
						: null;
			const proposal = {
				...input,
				matterKey: key,
				primary: { sourceId: primary.sourceId, id: primary.id },
				title: clean(input.title),
				summary: clean(input.summary),
				benefit: clean(input.benefit),
				delayCost: clean(input.delayCost),
				draft: clean(input.draft),
				unknowns: input.unknowns.map(clean),
			};
			const id = previous?.id ?? `prep_${randomUUID()}`;
			await sql.query(
				`INSERT INTO nudge_matters(id,account_id,bot_id,identity,proposal,sources,next_check,policy)
				VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(bot_id,identity) DO UPDATE SET proposal=EXCLUDED.proposal,sources=EXCLUDED.sources,
				next_check=CASE WHEN nudge_matters.snoozed_until>now() THEN nudge_matters.snoozed_until ELSE EXCLUDED.next_check END,
				policy=EXCLUDED.policy,updated_at=now()`,
				[
					id,
					accountId,
					botId,
					previous?.identity ?? identity,
					jsonbText(proposal),
					jsonbText(cited),
					nextCheck?.toISOString() ?? null,
					prefs.policy,
				],
			);
			const versions = fingerprint(sourceVersions(cited));
			const alreadyShown = previous?.notified_at !== null && previous?.notified_at !== undefined;
			const changed =
				previous !== undefined &&
				alreadyShown &&
				previous.notified_versions !== versions &&
				(input.materialChange !== "none" || previous.pending_delivery === versions) &&
				(input.materialChange !== "deadline_advanced" ||
					(deadline !== null &&
						previous.notified_deadline !== null &&
						deadline < previous.notified_deadline.getTime()));
			const snoozed = Boolean(previous?.snoozed_until && previous.snoozed_until.getTime() > now);
			const snoozeEnded = Boolean(previous?.snoozed_until && previous.snoozed_until.getTime() <= now);
			const delivery =
				input.delivery === "offer" &&
				input.evidence === "strong" &&
				input.impact !== "low" &&
				(!alreadyShown || changed || snoozeEnded) &&
				!snoozed
					? deliveryTime(current, now)
					: null;
			const allowed =
				delivery !== null &&
				(delivery.getTime() <= now || (input.impact === "high" && deadline !== null && deadline < delivery.getTime()));
			if (allowed) {
				const row = (await sql.query<Row>("SELECT * FROM nudge_matters WHERE id=$1 AND bot_id=$2", [id, botId]))
					.rows[0]!;
				const shown = { ...toWork(row), state: "offered" as const, notifiedAt: new Date().toISOString() };
				const entryId = await deps.deliver(sql, shown, row.entry_id ?? undefined);
				await sql.query(
					`UPDATE nudge_matters SET state='offered',entry_id=$3,notified_at=clock_timestamp(),notified_versions=$4,notified_deadline=$5,
					pending_delivery=NULL,snoozed_until=NULL WHERE id=$1 AND bot_id=$2`,
					[id, botId, entryId, versions, input.deadline],
				);
			} else if (delivery)
				await sql.query("UPDATE nudge_matters SET next_check=$3,pending_delivery=$4 WHERE id=$1 AND bot_id=$2", [
					id,
					botId,
					!deadline || delivery.getTime() < deadline ? delivery.toISOString() : null,
					versions,
				]);
			else if (previous?.pending_delivery)
				await sql.query("UPDATE nudge_matters SET pending_delivery=NULL WHERE id=$1 AND bot_id=$2", [id, botId]);
			const row = (await sql.query<Row>("SELECT * FROM nudge_matters WHERE id=$1 AND bot_id=$2", [id, botId])).rows[0]!;
			const issue = toWork(row);
			if (allowed) delivered = issue;
			const unchanged =
				previous !== undefined &&
				isDeepStrictEqual(
					{ ...previous.proposal, sources: sourceVersions(previous.sources) },
					{ ...row.proposal, sources: sourceVersions(row.sources) },
				) &&
				previous.next_check?.getTime() === row.next_check?.getTime();
			return { status: allowed ? "notified" : unchanged ? "unchanged" : "prepared", issue };
		});
		await deps.changed(delivered);
		return result;
	}
	async function screen(
		checkId: string,
		signal: AbortSignal,
		owner: object,
	): Promise<true | false | SourceReadResult[]> {
		const prefs = await state();
		const scope = prefs.policy;
		const { sourceIds, issuesDue } = await database.account(accountId, async (sql) => ({
			sourceIds: (
				await sql.query<{ source_id: string }>(
					"SELECT source_id FROM nudge_sources WHERE bot_id=$1 AND claimed_check=$2",
					[botId, checkId],
				)
			).rows.map((row) => row.source_id),
			issuesDue:
				(
					await sql.query(
						"SELECT 1 FROM nudge_matters WHERE bot_id=$1 AND claimed_check=$2 AND state IN ('open','offered') LIMIT 1",
						[botId, checkId],
					)
				).rows.length > 0,
		}));
		if (!sourceIds.length || issuesDue) return false;
		if (isQuietTime(prefs)) {
			await inCheck(checkId, (sql) =>
				sql.query(
					`UPDATE nudge_sources SET claimed_check=NULL,claimed_token=NULL,claimed_policy=NULL,claimed_signal=inspected_signal,next_poll=$3
					WHERE bot_id=$1 AND claimed_check=$2`,
					[botId, checkId, deliveryTime(prefs, Date.now())?.toISOString() ?? null],
				),
			);
			return true;
		}
		const sources = await catalog(signal);
		const toolSources = sourceIds.filter((id) =>
			sources.some((source) => source.id === id && source.readable && source.tools),
		);
		const reports: { sourceId: string; count: number; events: string[] }[] = [];
		if (deps.attention && toolSources.length)
			reports.push(
				...(
					await database.account(accountId, (sql) =>
						sql.query<{
							source_id: string;
							inspected_signal: string;
							claimed_signal: string;
							events: { signal: number; summary: string }[];
						}>(
							"SELECT source_id,inspected_signal,claimed_signal,events FROM nudge_sources WHERE bot_id=$1 AND claimed_check=$2 AND source_id=ANY(SELECT jsonb_array_elements_text($3::jsonb))",
							[botId, checkId, JSON.stringify(toolSources)],
						),
					)
				).rows.map((row) => ({
					sourceId: row.source_id,
					count: Number(row.claimed_signal) - Number(row.inspected_signal),
					events: row.events
						.filter(
							(event) => event.signal > Number(row.inspected_signal) && event.signal <= Number(row.claimed_signal),
						)
						.map((event) => event.summary),
				})),
			);
		const completeReports =
			reports.length === toolSources.length &&
			reports.every(
				(report) =>
					report.count > 0 &&
					report.events.length === report.count &&
					report.events.every((event) => event.length < EVENT_LENGTH),
			);
		const before = new Map(
			(
				await database.account(accountId, (sql) =>
					sql.query<{
						source_id: string;
						resource_id: string;
						version: string;
						source_revision: string;
						available: boolean | null;
					}>(
						`SELECT e.source_id,e.resource_id,e.version,e.source_revision,e.available FROM nudge_evidence e
						JOIN nudge_checks c ON c.id=e.check_id AND c.bot_id=e.bot_id
						WHERE e.bot_id=$1 AND e.source_id=ANY(SELECT jsonb_array_elements_text($2::jsonb)) AND e.screen_policy=$3 AND c.status='succeeded'`,
						[botId, JSON.stringify(sourceIds), scope],
					),
				)
			).rows.map(({ source_id, resource_id, ...record }) => [JSON.stringify([source_id, resource_id]), record]),
		);
		const reads: SourceReadResult[] = [];
		let changed = false;
		let bytes = 0;
		const pagesPerSource = Math.max(1, Math.floor(READ_LIMIT / sourceIds.length));
		const differs = (sourceId: string, record: { id: string; version: string; available: boolean }) => {
			const previous = before.get(JSON.stringify([sourceId, record.id]));
			return (
				previous?.version !== record.version ||
				previous.available !== record.available ||
				previous.source_revision !== sources.find((source) => source.id === sourceId)?.revision
			);
		};
		for (const sourceId of sourceIds) {
			const source = sources.find((item) => item.id === sourceId && item.readable);
			if (!source || source.tools) continue;
			for (let page = 0; page < pagesPerSource && bytes < SCREEN_BYTES; page++) {
				if ((issuedReads.get(checkId) ?? 0) >= READ_LIMIT) break;
				try {
					const request = { sourceId };
					const result = await read(checkId, request, signal, { expectedPolicy: scope, assessmentPolicy: scope });
					if (result.records.some((record) => record.error)) {
						await inCheck(checkId, (sql) =>
							sql.query(
								`UPDATE nudge_sources s SET ${RESTORED_SCAN},next_poll=${backoff("failures")},failures=failures+1
								WHERE s.bot_id=$1 AND s.source_id=$2 AND s.scan_check=$3`,
								[botId, sourceId, checkId],
							),
						);
						break;
					}
					changed ||= result.events.length > 0 || result.records.some((record) => differs(sourceId, record));
					const { remainingReads: _, ...snapshot } = result;
					bytes += Buffer.byteLength(JSON.stringify(snapshot));
					reads.push({ read: request, result: snapshot });
					if (!result.nextCursor) break;
				} catch (error) {
					signal.throwIfAborted();
					console.error(`bot ${botId}: preparation source read`, error);
					break;
				}
			}
		}
		const now = await catalog(signal);
		const valid = reads.filter(({ read: request }) => {
			const source = sources.find((item) => item.id === request.sourceId);
			return now.some((item) => item.id === source?.id && item.revision === source.revision && item.readable);
		});
		if ((!changed || !valid.length) && !toolSources.length) return true;
		if (deps.attention && completeReports && !valid.some(({ result }) => result.nextCursor)) {
			const records = valid.flatMap(({ read: request, result }) =>
				result.records.map((record) => ({
					source_id: request.sourceId,
					id: record.id,
					version: record.version,
					available: record.available,
				})),
			);
			const affected = await database.account(accountId, (sql) =>
				sql.query(
					`SELECT 1 FROM nudge_matters i CROSS JOIN LATERAL jsonb_array_elements(i.sources) r
					JOIN jsonb_to_recordset($2::jsonb) AS v(source_id text,id text,version text,available boolean)
					ON r->>'sourceId'=v.source_id AND r->>'id'=v.id
					WHERE i.bot_id=$1 AND i.state IN ('open','offered') AND (r->>'version' IS DISTINCT FROM v.version OR NOT v.available) LIMIT 1`,
					[botId, jsonbText(records)],
				),
			);
			if (!affected.rows.length) {
				const review = await needsReview(
					{
						owner,
						sources: valid.map(({ read: request, result }) => ({
							read: request,
							result: { ...result, records: result.records.filter((record) => differs(request.sourceId, record)) },
						})),
						reports,
						...(toolSources.length ? { matters: await index(signal) } : {}),
					},
					signal,
				);
				if (!review) {
					if (toolSources.length)
						await inCheck(checkId, async (sql) => {
							if ((await preparationState(sql, accountId)).policy !== scope)
								throw new Error("The monitoring rules changed. Start a new assessment.");
							await sql.query(
								`UPDATE nudge_sources s SET
								scan_checkpoint=CASE WHEN scan_check IS DISTINCT FROM $3 THEN ${SOURCE_CHECKPOINT} ELSE scan_checkpoint END,
								scan_check=$3,inspected_signal=GREATEST(inspected_signal,claimed_signal)
								FROM jsonb_to_recordset($4::jsonb) AS b(id text,revision text)
								WHERE s.bot_id=$1 AND s.source_id=ANY(SELECT jsonb_array_elements_text($2::jsonb)) AND s.claimed_check=$3 AND s.source_id=b.id AND s.revision=b.revision`,
								[
									botId,
									JSON.stringify(toolSources),
									checkId,
									JSON.stringify(
										sources
											.filter((source) => toolSources.includes(source.id))
											.map(({ id, revision }) => ({ id, revision })),
									),
								],
							);
						});
					return true;
				}
			}
		}
		return valid.length ? valid : false;
	}

	return { save, screen };
}
