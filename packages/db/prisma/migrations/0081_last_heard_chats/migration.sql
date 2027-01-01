ALTER TABLE channel_links ADD COLUMN last_heard_at bigint, ADD COLUMN yes_for jsonb NOT NULL DEFAULT '[]';

ALTER TABLE channel_replies ADD COLUMN later_runs jsonb NOT NULL DEFAULT '[]';

ALTER TABLE bot_requests ADD COLUMN later_runs jsonb NOT NULL DEFAULT '[]';
