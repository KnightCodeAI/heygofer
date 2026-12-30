ALTER TABLE channel_replies
  DROP COLUMN after_card,
  ADD COLUMN cards jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN card_run text;
ALTER TABLE bot_requests
  ADD COLUMN cards jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN card_run text;
