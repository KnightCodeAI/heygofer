import { redactSecrets } from "../memory/redact.ts";
import { fingerprint } from "./settings.ts";
import type { ObservationSource } from "./sources.ts";

export const READ_LIMIT = 12;

export const SOURCE_TIMEOUT = 45_000;

export const MINUTE = 60_000;

export const CHECK_INTERVAL = 30 * MINUTE;

export const PAGE_INTERVAL = 5 * MINUTE;

export const FRESHNESS = 2 * MINUTE;

export const MINIMUM_CHECK = 15 * MINUTE;

export const BATCH_LEAD = 15 * MINUTE;

export const DEADLINE_LEAD = 120 * MINUTE;

export const HORIZON_DAYS = 30;

export const HEARTBEAT = 5 * MINUTE;

export const EVENT_LIMIT = 10;

export const EVENT_LENGTH = 4000;

export const SCREEN_BYTES = 96_000;

export const STALE_CHECK = "2 hours";

export const failedWait = (failures: number) => Math.min(240 * MINUTE, 5 * MINUTE * 2 ** (failures - 1));

export const interval = (ms: number) => `interval '${ms / 1000} seconds'`;

export const backoff = (attempts: string, cap = 86_400) =>
	`clock_timestamp()+LEAST(${cap},1800*power(2,LEAST(${attempts},6)))*interval '1 second'`;

export const SOURCE_CHECKPOINT = `jsonb_build_object(
  'cursor',cursor,'scan_since',scan_since,'scan_started',scan_started,'complete_at',complete_at,
  'change_token',change_token,'inspected_signal',inspected_signal,'scan_policy',scan_policy,'scan_token',scan_token,'scan_signal',scan_signal)`;

export const RESTORED_SCAN = `cursor=s.scan_checkpoint->>'cursor',scan_since=(s.scan_checkpoint->>'scan_since')::timestamptz,
  scan_started=(s.scan_checkpoint->>'scan_started')::timestamptz,complete_at=(s.scan_checkpoint->>'complete_at')::timestamptz,
  change_token=s.scan_checkpoint->>'change_token',inspected_signal=COALESCE((s.scan_checkpoint->>'inspected_signal')::bigint,0),
  scan_policy=s.scan_checkpoint->>'scan_policy',scan_token=s.scan_checkpoint->>'scan_token',scan_signal=(s.scan_checkpoint->>'scan_signal')::bigint,scan_check=NULL,scan_checkpoint=NULL`;

export const matterKey = (value: string) =>
	/^[a-f0-9]{64}$/.test(value) ? value : fingerprint(value.trim().toLowerCase());

export const clean = (value: string) =>
	redactSecrets(value).replace(/(?:https?:\/\/|www\.|mailto:)[^\s<>]+/gi, "[source link]");

export const issuedReads = new Map<string, number>();

export const failedSources = new Map<string, Map<string, string>>();

export function releaseCheck(checkId: string): void {
	issuedReads.delete(checkId);
	failedSources.delete(checkId);
}

export function pick(source: ObservationSource | undefined): Partial<ObservationSource> {
	return source?.changeToken !== undefined ? { changeToken: source.changeToken } : {};
}
