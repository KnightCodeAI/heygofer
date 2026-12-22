-- The sign-in a browser turned notifications on with. Ending that sign-in ends its notifications. Nothing says which
-- sign-in the rows from before this belong to, so they go, and those browsers turn notifications on again.
DELETE FROM push_subscriptions;
ALTER TABLE push_subscriptions ADD COLUMN session_id text;
CREATE INDEX push_subscriptions_by_session ON push_subscriptions (session_id);
CREATE INDEX push_subscriptions_by_endpoint ON push_subscriptions (endpoint);

ALTER TABLE held_pushes ADD COLUMN kind text NOT NULL DEFAULT 'finish', ADD COLUMN topic text;

-- What a browser has not been told yet: the newest notification of each bot, without its words. Removing the browser
-- removes them.
CREATE TABLE owed_pushes (
  account_id text NOT NULL,
  endpoint text NOT NULL,
  bot_id text NOT NULL,
  kind text NOT NULL,
  topic text,
  at bigint NOT NULL,
  PRIMARY KEY (account_id, endpoint, bot_id),
  FOREIGN KEY (account_id, endpoint) REFERENCES push_subscriptions (account_id, endpoint) ON DELETE CASCADE
);
ALTER TABLE owed_pushes ENABLE ROW LEVEL SECURITY;
CREATE POLICY owed_pushes_account ON owed_pushes USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY owed_pushes_system ON owed_pushes USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON owed_pushes TO bots_app;
