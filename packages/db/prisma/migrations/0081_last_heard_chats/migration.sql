ALTER TABLE channel_links ADD COLUMN last_heard_at bigint, ADD COLUMN yes_for jsonb NOT NULL DEFAULT '[]';
