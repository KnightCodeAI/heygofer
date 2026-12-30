ALTER TABLE deleted_accounts ADD COLUMN credited_top_ups text[];
CREATE POLICY deleted_accounts_own ON deleted_accounts FOR SELECT USING (account_id = app_account_id());
