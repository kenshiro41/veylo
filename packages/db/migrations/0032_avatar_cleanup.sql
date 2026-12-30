-- Persist the old key in the same transaction that removes its attachment.
-- Zero marks a completed write, so the PUT grace period does not apply.
CREATE TRIGGER queue_avatar_cleanup AFTER DELETE ON attachments
WHEN instr(OLD.object_key, OLD.user_id || '/avatar/') = 1
  OR instr(OLD.object_key, OLD.user_id || '/profile-avatar/') = 1
BEGIN
  INSERT OR IGNORE INTO attachment_attempts (id, user_id, object_key, created_at)
  VALUES ('delete:' || OLD.object_key, OLD.user_id, OLD.object_key, 0);
END;
