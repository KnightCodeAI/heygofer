-- A connection made through the provider's sign-in page counts only once the account that started it came back signed
-- in: `approved`, and the hash of the one-time state in the address the provider sends the browser to.
ALTER TABLE integration_accounts
  ADD COLUMN approved boolean NOT NULL DEFAULT true,
  ADD COLUMN state_hash text;
CREATE UNIQUE INDEX integration_accounts_by_state ON integration_accounts (state_hash);
