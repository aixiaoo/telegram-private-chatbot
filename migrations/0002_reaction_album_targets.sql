ALTER TABLE message_mappings ADD COLUMN private_reaction_message_id INTEGER;
ALTER TABLE message_mappings ADD COLUMN topic_reaction_message_id INTEGER;

DROP TABLE IF EXISTS reaction_suppressions;
DROP INDEX IF EXISTS idx_users_thread_id;
