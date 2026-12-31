ALTER TABLE mail_routes ADD COLUMN settled boolean NOT NULL DEFAULT true;
ALTER TABLE mail_routes DROP CONSTRAINT mail_routes_pkey, ADD PRIMARY KEY (account_id, message_id);
