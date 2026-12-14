-- Set the requested owner login using the same PBKDF2 parameters as src/index.js.
-- Plaintext passwords are never stored in this migration.
-- The first successful login must set a new password.
-- Requires 0003 (app_users), 0004 (bootstrap lock), and 0006 (positions/permissions).
-- 0007 creates the 0001 owner if the user table was empty; this migration also handles an existing single owner.

-- If the sole owner already has another username, change that same row to 0001 only when the name is free.
-- Existing user IDs and linked business/audit records remain unchanged.
UPDATE app_users
SET username='0001',
    display_name='老板',
    password_salt='63b56e36d15a9af708799a599233b088',
    password_hash='dfe7b84f60651959e32c5d1a6656411d9cb6f299fe000417849fd18d846aa9b8',
    is_active=1,
    must_change_password=1,
    updated_at=CURRENT_TIMESTAMP
WHERE role='owner'
  AND (
    username='0001' COLLATE NOCASE
    OR NOT EXISTS (SELECT 1 FROM app_users AS existing WHERE existing.username='0001' COLLATE NOCASE)
  );

INSERT OR IGNORE INTO app_user_positions(user_id,position_id)
SELECT u.id,p.id
FROM app_users AS u
JOIN app_positions AS p ON p.code='owner'
WHERE u.username='0001' COLLATE NOCASE AND u.role='owner';

INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json)
SELECT 'system','reset_owner_login','app_user',u.id,'{"username":"0001","must_change_password":true}'
FROM app_users AS u
WHERE u.username='0001' COLLATE NOCASE AND u.role='owner'
  AND NOT EXISTS (
    SELECT 1 FROM audit_logs AS a
    WHERE a.action='reset_owner_login' AND a.entity_type='app_user' AND a.entity_id=u.id
  );
