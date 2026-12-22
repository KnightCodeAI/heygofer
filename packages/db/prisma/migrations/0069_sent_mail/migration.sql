-- `sent` marks a mail the account sent and whose return has not been counted yet. Only such a mail's return counts
-- against the account, once.
ALTER TABLE mail_routes ADD COLUMN sent boolean NOT NULL DEFAULT false;
