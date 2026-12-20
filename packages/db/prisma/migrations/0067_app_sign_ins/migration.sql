-- A connection made through the provider's sign-in page counts only once the account that started it came back signed
-- in: `approved`, and the hash of the state in the address the provider sends the browser to, with the time it ends.
-- Only connections known to be in use stay approved. Sign-ins that are open now were started without that address, so
-- they have to be started again.
ALTER TABLE integration_accounts
  ADD COLUMN approved boolean NOT NULL DEFAULT true,
  ADD COLUMN state_hash text,
  ADD COLUMN state_until timestamptz;
UPDATE integration_accounts held SET approved = false
WHERE (extra AND status = 'pending')
  OR (
    NOT extra
    AND NOT (
      seq = (
        SELECT MAX(seq) FROM integration_accounts newest
        WHERE newest.account_id = held.account_id AND newest.app_id = held.app_id AND NOT newest.extra
      )
      AND EXISTS (
        SELECT 1 FROM account_docs doc
        WHERE doc.account_id = held.account_id AND doc.key = 'connections'
          AND doc.value -> held.app_id ->> 'status' = 'connected'
      )
    )
  );
ALTER TABLE integration_accounts ALTER COLUMN approved SET DEFAULT false;
CREATE UNIQUE INDEX integration_accounts_by_state ON integration_accounts (state_hash);
