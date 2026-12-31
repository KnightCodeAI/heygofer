import { asOutsideText } from "../routines/triggers.ts";
import type { Sql } from "@heygofer/ports";
import type { EngineReads } from "./engine-reads.ts";
import {
	BATCH_LEAD,
	CHECK_INTERVAL,
	HORIZON_DAYS,
	PAGE_INTERVAL,
	RESTORED_SCAN,
	STALE_CHECK,
	backoff,
	failedWait,
	pick,
} from "./engine-shared.ts";
import type { Row } from "./engine.ts";
import { deliveryTime, isQuietTime, preparationChangedAt } from "./settings.ts";
import { randomUUID } from "node:crypto";

export function engineDue(ctx: EngineReads) {
	const { deps, accountId, botId, inAccount, state, catalog, toWork, nextWake } = ctx;
	async function waitsAfterFailure(sql: Sql): Promise<boolean> {
		const { rows } = await sql.query<{ failures: number; last: Date | null }>(
			`SELECT count(*)::int AS failures,max(finished_at) AS last FROM nudge_checks WHERE bot_id=$1 AND status='failed'
			AND created_at>COALESCE((SELECT max(created_at) FROM nudge_checks WHERE bot_id=$1 AND status='succeeded'),'-infinity')
			AND finished_at>$2`,
			[botId, new Date(await preparationChangedAt(sql, accountId)).toISOString()],
		);
		const { failures, last } = rows[0]!;
		return last !== null && Date.now() < last.getTime() + failedWait(failures);
	}
	async function due(): Promise<{ checkId?: string; next: Date }> {
		const snapshot = await catalog(undefined, true);
		const prefs = await state();
		const quietEnd = isQuietTime(prefs) ? deliveryTime(prefs, Date.now()) : null;
		const result = await inAccount(async (sql) => {
			await sql.query(
				`UPDATE nudge_checks SET status='failed',finished_at=now() WHERE bot_id=$1 AND status='running' AND created_at<now()-interval '${STALE_CHECK}'`,
				[botId],
			);
			await sql.query(
				`INSERT INTO nudge_closures(account_id,bot_id,identity,state,matter_key,primary_record,sources,updated_at)
				SELECT account_id,bot_id,identity,state,proposal->>'matterKey',proposal->'primary',(
				  SELECT jsonb_agg(jsonb_build_object('sourceId',s->>'sourceId','revision',s->>'revision','id',s->>'id','version',s->>'version'))
				  FROM jsonb_array_elements(sources) s
				),updated_at FROM nudge_matters
				WHERE bot_id=$1 AND state IN ('resolved','dismissed') AND updated_at<now()-interval '${HORIZON_DAYS} days'
				ON CONFLICT(bot_id,identity) DO UPDATE SET state=EXCLUDED.state,matter_key=EXCLUDED.matter_key,primary_record=EXCLUDED.primary_record,
				  sources=EXCLUDED.sources,updated_at=EXCLUDED.updated_at
				WHERE nudge_closures.updated_at<EXCLUDED.updated_at`,
				[botId],
			);
			await sql.query(
				`DELETE FROM nudge_matters WHERE bot_id=$1 AND state IN ('resolved','dismissed') AND updated_at<now()-interval '${HORIZON_DAYS} days'`,
				[botId],
			);
			await sql.query(
				`DELETE FROM nudge_evidence WHERE bot_id=$1 AND checked_at<now()-interval '${HORIZON_DAYS} days'`,
				[botId],
			);
			await sql.query(
				`DELETE FROM nudge_checks WHERE bot_id=$1 AND created_at<now()-interval '${HORIZON_DAYS} days' AND status<>'running'`,
				[botId],
			);
			await sql.query(
				`UPDATE nudge_sources s SET ${RESTORED_SCAN} FROM nudge_checks c
				WHERE s.bot_id=$1 AND c.bot_id=s.bot_id AND c.id=s.scan_check AND c.status='failed'`,
				[botId],
			);
			await sql.query(
				`UPDATE nudge_matters i SET next_check=clock_timestamp(),claimed_check=NULL FROM nudge_checks c
				WHERE i.bot_id=$1 AND c.bot_id=i.bot_id AND c.id=i.claimed_check AND c.status='failed' AND i.next_check IS NULL`,
				[botId],
			);
			await sql.query(
				`UPDATE nudge_sources s SET scan_check=NULL,scan_checkpoint=NULL FROM nudge_checks c
				WHERE s.bot_id=$1 AND c.bot_id=s.bot_id AND c.id=s.scan_check AND c.status='succeeded'`,
				[botId],
			);
			if (prefs.paused) return undefined;
			if (await deps.held?.(sql)) return undefined;
			const busy =
				(await sql.query("SELECT 1 FROM nudge_checks WHERE bot_id=$1 AND status='running' LIMIT 1", [botId])).rows
					.length > 0;
			if (busy) return undefined;
			const waits = await waitsAfterFailure(sql);
			if (quietEnd)
				await sql.query(
					`UPDATE nudge_matters SET next_check=$2 WHERE bot_id=$1 AND state IN ('open','offered') AND next_check<=now()
					AND (proposal->>'impact' IS DISTINCT FROM 'high' OR proposal->>'evidence' IS DISTINCT FROM 'strong'
					  OR proposal->>'deadline' IS NULL OR (proposal->>'deadline')::timestamptz>=$2)`,
					[botId, quietEnd.toISOString()],
				);
			const sources = (await catalog())
				.filter((source) =>
					snapshot.some((previous) => previous.id === source.id && previous.revision === source.revision),
				)
				.map((source) => ({ ...source, ...pick(snapshot.find((previous) => previous.id === source.id)) }));
			const issues = (
				await sql.query<Row>(
					"SELECT * FROM nudge_matters WHERE bot_id=$1 AND state IN ('open','offered') AND next_check<=now() ORDER BY next_check LIMIT 10 FOR UPDATE",
					[botId],
				)
			).rows;
			if (quietEnd && (waits || !issues.length)) return undefined;
			const stored = (
				await sql.query<{
					source_id: string;
					next_poll: Date | null;
					change_token: string | null;
					claimed_token: string | null;
					signal_version: string;
					inspected_signal: string;
					claimed_signal: string;
					scan_policy: string | null;
					claimed_policy: string | null;
					cursor: string | null;
					status: string;
					policy: string | null;
					events: { signal: number; summary: string }[];
				}>("SELECT * FROM nudge_sources WHERE bot_id=$1", [botId])
			).rows;
			const policy = prefs.policy;
			const retryRows = (
				await sql.query<{ source_id: string; resource_id: string }>(
					`SELECT source_id,resource_id FROM nudge_evidence e WHERE bot_id=$1 AND available IS NULL AND retry_after<=clock_timestamp()
					AND EXISTS(SELECT 1 FROM jsonb_array_elements($2::jsonb) a WHERE a->>'id'=e.source_id AND a->>'revision'=e.source_revision)
					ORDER BY retry_after LIMIT 100`,
					[
						botId,
						JSON.stringify(sources.filter((source) => !source.tools).map(({ id, revision }) => ({ id, revision }))),
					],
				)
			).rows;
			const retries = new Map<string, string[]>();
			for (const row of retryRows) {
				const ids = retries.get(row.source_id) ?? [];
				if (ids.length < 10) ids.push(row.resource_id);
				retries.set(row.source_id, ids);
			}
			const dueWithin = (horizon: number, polls = true) =>
				sources.filter((source) => {
					const previous = stored.find((row) => row.source_id === source.id);
					const pollDue = polls && (!previous?.next_poll || previous.next_poll.getTime() <= Date.now() + horizon);
					const changed = source.changeToken !== undefined && source.changeToken !== previous?.change_token;
					const dirty = Number(previous?.signal_version ?? 0) > Number(previous?.inspected_signal ?? 0);
					const unclaimed = Number(previous?.signal_version ?? 0) > Number(previous?.claimed_signal ?? 0);
					const changedWork = changed && (source.changeToken !== previous?.claimed_token || pollDue);
					const changedScope = previous?.scan_policy !== policy && (previous?.claimed_policy !== policy || pollDue);
					return (
						source.readable &&
						Boolean(source.changeToken !== undefined || dirty || previous?.cursor || retries.get(source.id)?.length) &&
						(previous?.status !== "blocked" || previous.policy !== policy) &&
						((polls && Boolean(retries.get(source.id)?.length)) ||
							changedScope ||
							(changedWork && (previous?.status !== "unavailable" || pollDue)) ||
							((!polls || source.changeToken === undefined) && unclaimed) ||
							(pollDue && (dirty || Boolean(previous?.cursor))))
					);
				});
			if ((waits || !issues.length) && !dueWithin(0, !waits).length) return undefined;
			const pending = quietEnd ? [] : dueWithin(BATCH_LEAD).slice(0, 10);
			const checkId = `chk_${randomUUID()}`;
			await sql.query("INSERT INTO nudge_checks(id,account_id,bot_id,status,policy) VALUES($1,$2,$3,'running',$4)", [
				checkId,
				accountId,
				botId,
				policy,
			]);
			for (const source of pending)
				await sql.query(
					`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,status,revision,next_poll,claimed_token,claimed_policy)
					VALUES($1,$2,$3,$4,'pending',$5,$6,$7,$8) ON CONFLICT(bot_id,source_id) DO UPDATE SET next_poll=EXCLUDED.next_poll,
					claimed_token=EXCLUDED.claimed_token,claimed_policy=EXCLUDED.claimed_policy,claimed_signal=nudge_sources.signal_version`,
					[
						accountId,
						botId,
						source.id,
						source.label,
						source.revision,
						new Date(
							Date.now() +
								(source.pollIntervalMs ??
									(stored.find((row) => row.source_id === source.id)?.cursor ? PAGE_INTERVAL : CHECK_INTERVAL)),
						).toISOString(),
						source.changeToken ?? null,
						policy,
					],
				);
			for (const source of pending)
				if (retries.get(source.id)?.length)
					await sql.query(
						`UPDATE nudge_evidence SET retry_after=${backoff("attempts")} WHERE bot_id=$1 AND source_id=$2 AND resource_id=ANY(SELECT jsonb_array_elements_text($3::jsonb)) AND available IS NULL`,
						[botId, source.id, JSON.stringify(retries.get(source.id) ?? [])],
					);
			if (!issues.length && !retries.size)
				await sql.query(
					"UPDATE nudge_sources SET claimed_check=$3 WHERE bot_id=$1 AND source_id=ANY(SELECT jsonb_array_elements_text($2::jsonb))",
					[botId, JSON.stringify(pending.map(({ id }) => id)), checkId],
				);
			await sql.query(
				"UPDATE nudge_matters SET next_check=NULL,claimed_check=$3 WHERE bot_id=$1 AND id=ANY(SELECT jsonb_array_elements_text($2::jsonb))",
				[botId, JSON.stringify(issues.map(({ id }) => id)), checkId],
			);
			const dueSources = pending.map(({ revision: _, changeToken: _token, ...source }) => {
				const row = stored.find((item) => item.source_id === source.id);
				return {
					...source,
					retryIds: retries.get(source.id) ?? [],
					events: (row?.events ?? [])
						.filter((event) => event.signal > Number(row?.inspected_signal ?? 0))
						.map(({ summary }) => summary),
				};
			});
			await deps.queueCheck(
				sql,
				checkId,
				`Assess the due sources and unresolved matters with fresh source reads. Resolve handled matters. Prepare useful private work, and let server policy decide delivery.\n${asOutsideText(
					"the due sources and matters",
					JSON.stringify({
						sources: dueSources,
						issues: issues.map((row) => {
							const { draft: _draft, ...issue } = toWork(row);
							return issue;
						}),
					}),
				)}`,
			);
			return checkId;
		});
		return { ...(result ? { checkId: result } : {}), next: await nextWake() };
	}

	return { due };
}
