-- The hash of every sign-in code a browser brought back, so only the first browser that brings one can use it.
CREATE TABLE oauth_codes (
  code_hash text PRIMARY KEY,
  seen_at bigint NOT NULL
);
CREATE INDEX oauth_codes_by_time ON oauth_codes (seen_at);
ALTER TABLE oauth_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY oauth_codes_system ON oauth_codes USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, DELETE ON oauth_codes TO bots_app;
