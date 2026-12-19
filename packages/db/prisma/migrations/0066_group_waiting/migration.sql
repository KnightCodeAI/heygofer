-- An owner's message in a group waits until a run takes it, is kept once per request, and a turn records how far the
-- member had read, so a message that comes while the group answers is neither lost nor skipped.
ALTER TABLE group_messages ADD COLUMN request_id text, ADD COLUMN waiting boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX group_messages_by_request ON group_messages (group_id, request_id);
CREATE INDEX group_messages_waiting ON group_messages (group_id) WHERE waiting;
ALTER TABLE group_turns ADD COLUMN seen integer;
UPDATE group_turns SET seen = (
	SELECT MAX(seq) FROM group_messages WHERE group_id = group_turns.group_id AND author = group_turns.member
) WHERE state = 'answered';
