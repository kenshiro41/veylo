-- The API verifies the algorithm, signatures and target bindings. Refuse
-- classical writes even if an older server is restarted on this database.
ALTER TABLE users ADD COLUMN min_device_suite integer NOT NULL DEFAULT 1 CHECK(min_device_suite IN (1,2));
--> statement-breakpoint
CREATE TRIGGER device_suite_floor
BEFORE UPDATE OF min_device_suite, recovery_public_key ON users
WHEN NEW.min_device_suite < OLD.min_device_suite
  OR (NEW.min_device_suite = 2 AND length(NEW.recovery_public_key) IS NOT 2646)
BEGIN
  SELECT RAISE(ABORT, 'device suite mismatch');
END;
--> statement-breakpoint
CREATE TRIGGER approved_device_suite_insert
BEFORE INSERT ON devices
WHEN NEW.status = 'approved' AND (length(NEW.sign_public_key) IS NOT 2646 OR length(NEW.encrypt_public_key) IS NOT 1579)
  AND EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND min_device_suite = 2)
BEGIN
  SELECT RAISE(ABORT, 'device suite mismatch');
END;
--> statement-breakpoint
CREATE TRIGGER approved_device_suite_update
BEFORE UPDATE OF status, sign_public_key, encrypt_public_key ON devices
WHEN NEW.status = 'approved' AND (length(NEW.sign_public_key) IS NOT 2646 OR length(NEW.encrypt_public_key) IS NOT 1579)
  AND EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND min_device_suite = 2)
BEGIN
  SELECT RAISE(ABORT, 'device suite mismatch');
END;
--> statement-breakpoint
-- INSERT also guards the ON CONFLICT DO UPDATE path.
CREATE TRIGGER personal_grant_suite_floor
BEFORE INSERT ON device_key_grants
WHEN (substr(NEW.ephemeral_public_key,1,4) <> 'VQ2_' OR length(NEW.ephemeral_public_key) <> 1455 OR length(NEW.signature) <> 4498)
  AND EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND min_device_suite = 2)
BEGIN
  SELECT RAISE(ABORT, 'device suite mismatch');
END;
--> statement-breakpoint
CREATE TRIGGER workspace_grant_suite_floor
BEFORE INSERT ON workspace_key_grants
WHEN NEW.suite <> 'mlkem768-hkdf-sha256-aes256gcm-mldsa65-ed25519-sha512-v2'
  AND EXISTS (SELECT 1 FROM users WHERE id = NEW.target_user_id AND min_device_suite = 2)
BEGIN
  SELECT RAISE(ABORT, 'device suite mismatch');
END;
