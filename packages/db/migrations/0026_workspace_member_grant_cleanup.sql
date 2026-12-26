CREATE TRIGGER workspace_member_grant_cleanup
AFTER DELETE ON workspace_members
BEGIN
  DELETE FROM workspace_key_grants
  WHERE workspace_id = OLD.workspace_id
    AND membership_id = OLD.id
    AND target_user_id = OLD.user_id;
END;
