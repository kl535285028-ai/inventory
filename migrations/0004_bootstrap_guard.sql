-- A singleton guard makes the first-owner bootstrap atomic under concurrent requests.
CREATE TABLE IF NOT EXISTS app_bootstrap_lock (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  initialized_by TEXT NOT NULL,
  initialized_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TRIGGER IF NOT EXISTS trg_app_bootstrap_lock_immutable_update
BEFORE UPDATE ON app_bootstrap_lock
BEGIN
  SELECT RAISE(ABORT,'系统首次初始化锁不可修改');
END;

CREATE TRIGGER IF NOT EXISTS trg_app_bootstrap_lock_immutable_delete
BEFORE DELETE ON app_bootstrap_lock
BEGIN
  SELECT RAISE(ABORT,'系统首次初始化锁不可删除');
END;
