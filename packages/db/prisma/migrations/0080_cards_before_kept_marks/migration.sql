UPDATE bot_inputs SET input = left(input, -length('"afterCard":true}')) || '"outside":"web"}'
WHERE input LIKE '%"afterCard":true}';
INSERT INTO bot_meta (account_id, bot_id, key, value)
SELECT cards.account_id, cards.bot_id, 'card_turn:' || cards.id,
  '{"current":false,"marks":{"current-run":"web","current-run:others":"web"}}'
FROM (
  SELECT p.account_id, p.bot_id, unnest(ARRAY[p.id, a.id]) AS id,
    p.state = 'pending' OR (p.state = 'allowed' AND (a.state = 'pending' OR a.sending_until IS NOT NULL
      OR (a.state = 'unknown' AND a.approved_at > (extract(epoch FROM now()) - 86400) * 1000))) AS waits
  FROM approvals p JOIN actions a ON a.id = p.action_id
  UNION ALL
  SELECT account_id, bot_id, id,
    entry #>> '{card,state}' IN ('requested', 'active', 'open')
      OR (entry #>> '{card,type}' = 'question' AND entry #>> '{card,answer}' IS NULL)
  FROM host_entries WHERE entry ->> 'kind' = 'card'
) cards
WHERE cards.waits
  OR EXISTS (SELECT 1 FROM bot_inputs i WHERE i.bot_id = cards.bot_id AND strpos(i.input, '"afterCard":"' || cards.id || '"') > 0)
ON CONFLICT (bot_id, key) DO NOTHING;
DELETE FROM provenance
WHERE starts_with(run_id, 'current-run:') AND run_id NOT IN ('current-run:others', 'current-run:computer');
