-- Pre-create a single owner login for first access.
-- Temporary password is 88888888 and must be changed immediately at first login.
-- Password is stored as PBKDF2-HMAC-SHA256 (210,000 iterations), never in plaintext.
-- Depends on migrations 0003, 0004 and 0006. Safe to apply once through D1 migrations.

INSERT OR IGNORE INTO app_users
  (username, display_name, password_salt, password_hash, role, is_active, must_change_password)
SELECT
  '0001', '老板', 'b230c74818929820ea160caa259858ab', '64fea345edc7818eca964f9c535033054a2ff00ca373cacd242d362536965e83', 'owner', 1, 1
WHERE NOT EXISTS (SELECT 1 FROM app_users);

INSERT OR IGNORE INTO app_user_positions(user_id, position_id)
SELECT u.id, p.id
FROM app_users u JOIN app_positions p ON p.code = 'owner'
WHERE u.username = '0001' COLLATE NOCASE AND u.role = 'owner';

INSERT OR IGNORE INTO app_bootstrap_lock(id, initialized_by)
SELECT 1, '预置老板账号 0001'
WHERE EXISTS (SELECT 1 FROM app_users WHERE username='0001' COLLATE NOCASE AND role='owner');

INSERT INTO audit_logs(actor, action, entity_type, entity_id, details_json)
SELECT 'system', 'seed_owner_login', 'app_user', id, '{"username":"0001","must_change_password":true}'
FROM app_users
WHERE username='0001' COLLATE NOCASE AND role='owner'
  AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE action='seed_owner_login' AND entity_type='app_user' AND entity_id=app_users.id);
