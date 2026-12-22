ALTER TABLE owed_pushes DROP CONSTRAINT owed_pushes_pkey, ADD PRIMARY KEY (account_id, endpoint, bot_id, kind);
