-- A rejected write reports zero changes, so later statements in the D1 batch stay fenced.
CREATE TRIGGER users_key_generation_guard
BEFORE UPDATE OF bundle, access_key_version ON users
WHEN NEW.access_key_version NOT IN (OLD.access_key_version, OLD.access_key_version + 1)
  OR COALESCE(json_extract(NEW.bundle, '$.passkeyAccess.keyVersion'), 1) IS NOT NEW.access_key_version
  OR (json_type(OLD.bundle, '$.passkeyAccess') IS 'object'
    AND json_type(NEW.bundle, '$.passkeyAccess') IS NOT 'object')
  OR EXISTS (
    SELECT 1 FROM vaults
    LEFT JOIN json_each(NEW.bundle, '$.vaults') v
      ON json_extract(v.value, '$.id') = vaults.id AND json_extract(v.value, '$.kind') = vaults.kind
    WHERE vaults.user_id = OLD.id AND vaults.kind <> 'workspace'
      AND json_extract(v.value, '$.keyVersion') IS NOT vaults.key_version
      AND (json_extract(v.value, '$.keyVersion') IS NOT (vaults.key_version + 1)
        OR (json_type(OLD.bundle, '$.passkeyAccess') IS 'object'
          AND NEW.access_key_version = OLD.access_key_version))
  )
BEGIN
  SELECT RAISE(IGNORE);
END;
