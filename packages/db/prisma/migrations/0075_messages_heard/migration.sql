-- The chat messages an account's bots have heard, so a message the chat app delivers again is not heard twice.
-- `hearing_until` is set while a server is still reading the message, and is pushed on until it is done: a row whose
-- time has passed belongs to a server that stopped, and the next delivery takes it over. Without it the message was
-- heard. Rows go after the chat apps have stopped delivering again.
CREATE TABLE chat_messages_heard (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  id text NOT NULL,
  hearing_until bigint,
  at bigint NOT NULL,
  PRIMARY KEY (account_id, id)
);
CREATE INDEX chat_messages_heard_by_age ON chat_messages_heard (account_id, at);
ALTER TABLE chat_messages_heard ENABLE ROW LEVEL SECURITY;
CREATE POLICY chat_messages_heard_account ON chat_messages_heard USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY chat_messages_heard_system ON chat_messages_heard USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_messages_heard TO bots_app;
