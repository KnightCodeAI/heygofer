-- The sign-in a browser turned notifications on with. Ending that sign-in ends its notifications. Rows from before this
-- have none until the app is opened there again.
ALTER TABLE push_subscriptions ADD COLUMN session_id text;
