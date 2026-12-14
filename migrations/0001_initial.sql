PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  location_type TEXT NOT NULL DEFAULT 'warehouse' CHECK(location_type IN ('warehouse','kitchen','bar','branch')),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact_person TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  payment_terms TEXT,
  lead_time_days INTEGER NOT NULL DEFAULT 1 CHECK(lead_time_days >= 0),
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT UNIQUE,
  name TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id),
  base_unit TEXT NOT NULL,
  purchase_unit TEXT,
  purchase_to_base REAL NOT NULL DEFAULT 1 CHECK(purchase_to_base > 0),
  min_stock REAL NOT NULL DEFAULT 0 CHECK(min_stock >= 0),
  safety_stock REAL NOT NULL DEFAULT 0 CHECK(safety_stock >= 0),
  target_stock REAL NOT NULL DEFAULT 0 CHECK(target_stock >= 0),
  default_supplier_id INTEGER REFERENCES suppliers(id),
  storage_location TEXT,
  shelf_life_days INTEGER,
  last_unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(last_unit_cost_cents >= 0),
  is_active INTEGER NOT NULL DEFAULT 1,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stock_balances (
  item_id INTEGER NOT NULL REFERENCES items(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  quantity REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(item_id, location_id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  movement_type TEXT NOT NULL CHECK(movement_type IN ('opening','purchase_receive','issue','waste','transfer_in','transfer_out','adjustment','return')),
  quantity REAL NOT NULL CHECK(quantity <> 0),
  unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(unit_cost_cents >= 0),
  reference_type TEXT,
  reference_id INTEGER,
  batch_code TEXT,
  expiry_date TEXT,
  reason TEXT,
  performed_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_number TEXT NOT NULL UNIQUE,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','ordered','part_received','received','cancelled')),
  order_date TEXT NOT NULL DEFAULT CURRENT_DATE,
  expected_date TEXT,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by TEXT,
  approved_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id),
  ordered_qty REAL NOT NULL CHECK(ordered_qty > 0),
  received_qty REAL NOT NULL DEFAULT 0 CHECK(received_qty >= 0),
  unit_cost_cents INTEGER NOT NULL DEFAULT 0 CHECK(unit_cost_cents >= 0),
  line_total_cents INTEGER NOT NULL DEFAULT 0 CHECK(line_total_cents >= 0)
);

CREATE TABLE IF NOT EXISTS stock_counts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  count_number TEXT NOT NULL UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','posted','cancelled')),
  counted_by TEXT,
  counted_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stock_count_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stock_count_id INTEGER NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id),
  system_qty REAL NOT NULL,
  counted_qty REAL NOT NULL,
  variance_qty REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER,
  details_json TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_items_category ON items(category_id);
CREATE INDEX IF NOT EXISTS idx_movements_item_date ON stock_movements(item_id, created_at);
CREATE INDEX IF NOT EXISTS idx_movements_location_date ON stock_movements(location_id, created_at);
CREATE INDEX IF NOT EXISTS idx_po_supplier_status ON purchase_orders(supplier_id, status);
CREATE INDEX IF NOT EXISTS idx_po_items_item ON purchase_order_items(item_id);
CREATE INDEX IF NOT EXISTS idx_batches_expiry ON stock_movements(expiry_date);

INSERT OR IGNORE INTO locations(name, location_type) VALUES ('Main Store', 'warehouse');
INSERT OR IGNORE INTO categories(name) VALUES ('冷藏'), ('冷冻'), ('干货'), ('饮料'), ('包装材料'), ('清洁用品');
