ALTER TABLE app_users ADD COLUMN last_login_at TEXT;
CREATE INDEX IF NOT EXISTS idx_app_users_last_login ON app_users(last_login_at);
