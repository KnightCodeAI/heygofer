UPDATE inbox_items SET done = true WHERE bot_id = 'account' AND entry_id IS NULL AND NOT done;
