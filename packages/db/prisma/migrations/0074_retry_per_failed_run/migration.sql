ALTER TABLE routine_retries
  ADD COLUMN request_id text NOT NULL DEFAULT '',
  DROP CONSTRAINT routine_retries_pkey,
  ADD PRIMARY KEY (routine_id, request_id);
