PRAGMA foreign_keys = ON;

-- Authentication: passwords are PBKDF2 hashes; only hashed session tokens are stored.
CREATE TABLE IF NOT EXISTS app_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','manager','staff')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK(must_change_password IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS app_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES app_users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_app_sessions_expiry ON app_sessions(expires_at);

-- Per-item Monday-Sunday target stock. NULL location means store-wide target.
CREATE TABLE IF NOT EXISTS weekly_stock_targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id),
  weekday INTEGER NOT NULL CHECK(weekday BETWEEN 1 AND 7), -- Monday=1 ... Sunday=7
  target_qty REAL NOT NULL CHECK(target_qty >= 0),
  updated_by INTEGER REFERENCES app_users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(item_id, weekday)
);
CREATE INDEX IF NOT EXISTS idx_weekly_targets_day ON weekly_stock_targets(weekday,item_id);

-- POS product SKU aliases point to a sales recipe; ingredients remain inventory SKUs.
CREATE TABLE IF NOT EXISTS pos_sku_mappings (
  pos_sku TEXT PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id),
  pos_product_name TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_pos_sku_mapping_recipe ON pos_sku_mappings(recipe_id);

-- One daily closing batch is posted per POS source / sale date / stock location.
CREATE TABLE IF NOT EXISTS daily_sales_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  sale_date TEXT NOT NULL,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  file_name TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  product_count INTEGER NOT NULL DEFAULT 0,
  total_quantity REAL NOT NULL DEFAULT 0,
  total_sales_cents INTEGER NOT NULL DEFAULT 0 CHECK(total_sales_cents >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','posted','reversed','failed')),
  imported_by INTEGER REFERENCES app_users(id),
  reverse_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  posted_at TEXT,
  reversed_at TEXT
);
DROP INDEX IF EXISTS uq_daily_sales_posted_source_day_location;
CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_sales_active_source_day_location
  ON daily_sales_batches(source,sale_date,location_id) WHERE status IN ('pending','posted');
CREATE INDEX IF NOT EXISTS idx_daily_sales_date ON daily_sales_batches(sale_date,status);
CREATE TABLE IF NOT EXISTS daily_sales_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL REFERENCES daily_sales_batches(id),
  pos_sku TEXT NOT NULL,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id),
  product_name_snapshot TEXT NOT NULL,
  quantity REAL NOT NULL CHECK(quantity > 0),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK(total_cents >= 0),
  recipe_snapshot_json TEXT NOT NULL,
  UNIQUE(batch_id,pos_sku)
);
CREATE TABLE IF NOT EXISTS daily_sales_consumptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL REFERENCES daily_sales_batches(id),
  sales_line_id INTEGER NOT NULL REFERENCES daily_sales_lines(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  quantity REAL NOT NULL CHECK(quantity > 0),
  unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(unit_cost_cents >= 0)
);
CREATE INDEX IF NOT EXISTS idx_sales_consumption_batch ON daily_sales_consumptions(batch_id,item_id);

-- Receipt documents make partial receiving and duplicate submission safe.
CREATE TABLE IF NOT EXISTS purchase_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_no TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  delivery_note_no TEXT,
  receipt_date TEXT NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','posted','failed')),
  received_by INTEGER REFERENCES app_users(id),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK(total_cents >= 0),
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  posted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipts_po ON purchase_receipts(purchase_order_id,status);
CREATE TABLE IF NOT EXISTS purchase_receipt_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id INTEGER NOT NULL REFERENCES purchase_receipts(id),
  purchase_order_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  received_qty REAL NOT NULL CHECK(received_qty > 0),
  unit_cost_cents INTEGER NOT NULL CHECK(unit_cost_cents >= 0),
  batch_code TEXT,
  expiry_date TEXT
);

-- Append-only supplier AP ledger. Invoice/payment/credit note are separate documents.
CREATE TABLE IF NOT EXISTS ap_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  entry_type TEXT NOT NULL CHECK(entry_type IN ('invoice','payment','credit_note','debit_note')),
  entry_no TEXT NOT NULL UNIQUE,
  entry_date TEXT NOT NULL DEFAULT CURRENT_DATE,
  due_date TEXT,
  amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
  source_type TEXT,
  source_id INTEGER,
  notes TEXT,
  created_by INTEGER REFERENCES app_users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ap_source_entry ON ap_entries(source_type,source_id,entry_type) WHERE source_type IS NOT NULL AND source_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ap_supplier_date ON ap_entries(supplier_id,entry_date,entry_type);
CREATE TABLE IF NOT EXISTS ap_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_entry_id INTEGER NOT NULL REFERENCES ap_entries(id),
  invoice_entry_id INTEGER NOT NULL REFERENCES ap_entries(id),
  amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(payment_entry_id,invoice_entry_id)
);
CREATE TRIGGER IF NOT EXISTS trg_ap_allocation_validate
BEFORE INSERT ON ap_allocations
BEGIN
  SELECT CASE WHEN (SELECT entry_type FROM ap_entries WHERE id=NEW.payment_entry_id) <> 'payment'
    THEN RAISE(ABORT,'付款分配的付款单类型错误') END;
  SELECT CASE WHEN (SELECT entry_type FROM ap_entries WHERE id=NEW.invoice_entry_id) <> 'invoice'
    THEN RAISE(ABORT,'付款只能分配给供应商发票') END;
  SELECT CASE WHEN (SELECT supplier_id FROM ap_entries WHERE id=NEW.payment_entry_id) <> (SELECT supplier_id FROM ap_entries WHERE id=NEW.invoice_entry_id)
    THEN RAISE(ABORT,'供应商不匹配') END;
  SELECT CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM ap_allocations WHERE payment_entry_id=NEW.payment_entry_id),0)+NEW.amount_cents > (SELECT amount_cents FROM ap_entries WHERE id=NEW.payment_entry_id)
    THEN RAISE(ABORT,'付款分配超过付款金额') END;
  SELECT CASE WHEN COALESCE((SELECT SUM(amount_cents) FROM ap_allocations WHERE invoice_entry_id=NEW.invoice_entry_id),0)+NEW.amount_cents > (SELECT amount_cents FROM ap_entries WHERE id=NEW.invoice_entry_id)
    THEN RAISE(ABORT,'付款分配超过发票未付金额') END;
END;

-- Purchase returns reduce stock and create supplier credit notes; history is never deleted.
CREATE TABLE IF NOT EXISTS supplier_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_no TEXT NOT NULL UNIQUE,
  purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  return_date TEXT NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','posted','cancelled')),
  reason TEXT,
  created_by INTEGER REFERENCES app_users(id),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK(total_cents >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  posted_at TEXT
);
CREATE TABLE IF NOT EXISTS supplier_return_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id INTEGER NOT NULL REFERENCES supplier_returns(id),
  purchase_order_item_id INTEGER NOT NULL REFERENCES purchase_order_items(id),
  purchase_receipt_line_id INTEGER NOT NULL REFERENCES purchase_receipt_lines(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  quantity REAL NOT NULL CHECK(quantity > 0),
  unit_cost_cents INTEGER NOT NULL CHECK(unit_cost_cents >= 0)
);
CREATE INDEX IF NOT EXISTS idx_supplier_returns_po ON supplier_returns(purchase_order_id,status);

-- Cost audit trail. It does not replace the legacy last cost field.
CREATE TABLE IF NOT EXISTS item_cost_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id),
  supplier_id INTEGER REFERENCES suppliers(id),
  purchase_order_id INTEGER REFERENCES purchase_orders(id),
  receipt_id INTEGER REFERENCES purchase_receipts(id),
  unit_cost_cents INTEGER NOT NULL CHECK(unit_cost_cents >= 0),
  recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_item_cost_history_item ON item_cost_history(item_id,recorded_at DESC);

-- Posting assertion: inserting ok=0 aborts the whole D1 batch transaction.
CREATE TABLE IF NOT EXISTS posting_assertions (
  ok INTEGER NOT NULL CHECK(ok=1)
);

-- Protect balances and ledger history from obvious unsafe direct writes.
CREATE TRIGGER IF NOT EXISTS trg_stock_balance_nonnegative_insert
BEFORE INSERT ON stock_balances WHEN NEW.quantity < 0
BEGIN SELECT RAISE(ABORT,'库存不能为负数'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_balance_nonnegative_update
BEFORE UPDATE OF quantity ON stock_balances WHEN NEW.quantity < 0
BEGIN SELECT RAISE(ABORT,'库存不能为负数'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_movements_immutable_update
BEFORE UPDATE ON stock_movements
BEGIN SELECT RAISE(ABORT,'库存流水不可修改，请使用反向流水冲销'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_movements_immutable_delete
BEFORE DELETE ON stock_movements
BEGIN SELECT RAISE(ABORT,'库存流水不可删除'); END;

INSERT OR IGNORE INTO item_cost_history(item_id,unit_cost_cents)
SELECT id,last_unit_cost_cents FROM items WHERE last_unit_cost_cents>0;

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  succeeded INTEGER NOT NULL DEFAULT 0 CHECK(succeeded IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_window ON auth_login_attempts(username,ip_hash,created_at);

-- Purchase units are entered at PO/receiving screens; inventory ledger stays in base units.
ALTER TABLE purchase_order_items ADD COLUMN ordered_purchase_qty REAL NOT NULL DEFAULT 0;
ALTER TABLE purchase_order_items ADD COLUMN received_purchase_qty REAL NOT NULL DEFAULT 0;
ALTER TABLE purchase_order_items ADD COLUMN purchase_unit TEXT;
ALTER TABLE purchase_order_items ADD COLUMN conversion_factor REAL NOT NULL DEFAULT 1;
ALTER TABLE purchase_order_items ADD COLUMN purchase_unit_cost_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchase_receipt_lines ADD COLUMN received_purchase_qty REAL NOT NULL DEFAULT 0;
ALTER TABLE purchase_receipt_lines ADD COLUMN purchase_unit TEXT;
ALTER TABLE purchase_receipt_lines ADD COLUMN conversion_factor REAL NOT NULL DEFAULT 1;
UPDATE purchase_order_items SET ordered_purchase_qty=ordered_qty,received_purchase_qty=received_qty,conversion_factor=1,purchase_unit_cost_cents=unit_cost_cents WHERE ordered_purchase_qty=0;
UPDATE purchase_order_items SET purchase_unit=(SELECT COALESCE(NULLIF(purchase_unit,''),base_unit) FROM items WHERE items.id=purchase_order_items.item_id) WHERE purchase_unit IS NULL OR purchase_unit='';
UPDATE purchase_receipt_lines SET received_purchase_qty=received_qty,purchase_unit=(SELECT COALESCE(NULLIF(purchase_unit,''),base_unit) FROM items WHERE items.id=purchase_receipt_lines.item_id) WHERE received_purchase_qty=0;


-- Idempotency for supplier returns, transfers and supplier payments.
ALTER TABLE supplier_returns ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_returns_idempotency ON supplier_returns(idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE stock_transfers ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_transfers_idempotency ON stock_transfers(idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE ap_entries ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ap_entries_idempotency ON ap_entries(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Financial journal rows and allocations are append-only; corrections use reversal / credit documents.
CREATE TRIGGER IF NOT EXISTS trg_ap_entries_immutable_update
BEFORE UPDATE ON ap_entries BEGIN SELECT RAISE(ABORT,'应付账款单据不可修改，请使用付款或贷项单据冲销'); END;
CREATE TRIGGER IF NOT EXISTS trg_ap_entries_immutable_delete
BEFORE DELETE ON ap_entries BEGIN SELECT RAISE(ABORT,'应付账款单据不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_ap_allocations_immutable_update
BEFORE UPDATE ON ap_allocations BEGIN SELECT RAISE(ABORT,'付款分配不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_ap_allocations_immutable_delete
BEFORE DELETE ON ap_allocations BEGIN SELECT RAISE(ABORT,'付款分配不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_immutable_update
BEFORE UPDATE ON audit_logs BEGIN SELECT RAISE(ABORT,'审计日志不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_logs_immutable_delete
BEFORE DELETE ON audit_logs BEGIN SELECT RAISE(ABORT,'审计日志不可删除'); END;


-- Create a one-time ledger baseline so legacy balances reconcile with their movement history.
-- This adjusts only the new ledger; stock_balances themselves are never overwritten.
INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reason,performed_by)
SELECT b.item_id,b.location_id,'adjustment',ROUND(b.quantity-COALESCE(SUM(m.quantity),0),6),i.last_unit_cost_cents,'migration_baseline','系统升级前库存账本基准差额（保留原库存余额）','system'
FROM stock_balances b
JOIN items i ON i.id=b.item_id
LEFT JOIN stock_movements m ON m.item_id=b.item_id AND m.location_id=b.location_id
GROUP BY b.item_id,b.location_id,b.quantity,i.last_unit_cost_cents
HAVING ABS(b.quantity-COALESCE(SUM(m.quantity),0))>0.000001;


-- Additional idempotency keys for one-click stock loss, expenses and account transactions.
ALTER TABLE stock_movements ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_idempotency ON stock_movements(idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE expenses ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_expenses_idempotency ON expenses(idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE finance_transactions ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_transactions_idempotency ON finance_transactions(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Prevent concurrent or duplicated supplier payments from exceeding net payable after credit notes.
CREATE TRIGGER IF NOT EXISTS trg_ap_payment_not_overpay
BEFORE INSERT ON ap_entries WHEN NEW.entry_type='payment'
BEGIN
  SELECT CASE WHEN NEW.amount_cents > MAX(0,COALESCE((
    SELECT SUM(CASE WHEN entry_type IN ('invoice','debit_note') THEN amount_cents WHEN entry_type IN ('payment','credit_note') THEN -amount_cents ELSE 0 END)
    FROM ap_entries WHERE supplier_id=NEW.supplier_id
  ),0)) THEN RAISE(ABORT,'付款金额超过供应商净应付余额') END;
END;

ALTER TABLE purchase_orders ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_orders_idempotency ON purchase_orders(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Reversal requests are also idempotent; one batch can only be reversed once.
ALTER TABLE daily_sales_batches ADD COLUMN reverse_idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_batch_reverse_key ON daily_sales_batches(reverse_idempotency_key) WHERE reverse_idempotency_key IS NOT NULL;

-- Prevent double creation of a stock-count document after a retry.
ALTER TABLE stock_counts ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_counts_idempotency ON stock_counts(idempotency_key) WHERE idempotency_key IS NOT NULL;
