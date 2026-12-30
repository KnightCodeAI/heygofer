ALTER TABLE owed_pushes
  DROP CONSTRAINT owed_pushes_pkey,
  ALTER COLUMN topic TYPE text USING coalesce(topic, ''),
  ALTER COLUMN topic SET DEFAULT '',
  ALTER COLUMN topic SET NOT NULL,
  ADD PRIMARY KEY (account_id, endpoint, bot_id, kind, topic);
