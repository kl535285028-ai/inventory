-- Custom job positions and granular permissions. Depends on 0003 app_users.
-- This migration is additive: it does not alter existing inventory or finance records.
CREATE TABLE IF NOT EXISTS app_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT,
  is_system INTEGER NOT NULL DEFAULT 0 CHECK(is_system IN (0,1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS app_permissions (
  code TEXT PRIMARY KEY,
  module TEXT NOT NULL,
  label TEXT NOT NULL,
  description TEXT,
  sort_order INTEGER NOT NULL DEFAULT 100
);

CREATE TABLE IF NOT EXISTS app_position_permissions (
  position_id INTEGER NOT NULL REFERENCES app_positions(id) ON DELETE CASCADE,
  permission_code TEXT NOT NULL REFERENCES app_permissions(code),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(position_id, permission_code)
);

CREATE TABLE IF NOT EXISTS app_user_positions (
  user_id INTEGER PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  position_id INTEGER NOT NULL REFERENCES app_positions(id)
);
CREATE INDEX IF NOT EXISTS idx_app_user_positions_position ON app_user_positions(position_id);

INSERT OR IGNORE INTO app_positions(code,name,description,is_system,is_active)
VALUES
 ('owner','老板','系统最高权限，不能删除或降级。',1,1),
 ('manager','店长','默认营运管理职位，可由老板调整权限。',0,1),
 ('cashier','收银','默认收银职位，可由老板调整权限。',0,1);

INSERT OR IGNORE INTO app_permissions(code,module,label,description,sort_order) VALUES
 ('dashboard.view','总览','查看仓库总览','查看首页运营数据。',10),
 ('dashboard.financials.view','总览','查看总览金额','查看总览中的库存估值、采购额和支出金额。',11),
 ('items.view','货品','查看货品','查看货品资料及当前库存。',20),
 ('items.create','货品','新增货品','建立库存货品。',21),
 ('items.edit','货品','编辑货品','修改库存货品资料。',22),
 ('items.import','货品','导入货品','CSV 导入货品主档。',23),
 ('items.export','货品','导出货品','导出货品及库存资料。',24),
 ('items.opening_stock','货品','导入期初库存','执行期初库存导入。',25),
 ('categories.manage','货品','管理分类','新增货品分类。',26),
 ('suppliers.view','供应商','查看供应商','查看供应商资料。',30),
 ('suppliers.manage','供应商','管理供应商','新增、修改及导入供应商。',31),
 ('locations.view','仓库','查看仓库','查看仓库和库位。',40),
 ('locations.manage','仓库','管理仓库','新增、修改和停用仓库。',41),
 ('reorder.view','补货','查看补货建议','查看每日补货量和采购建议。',50),
 ('purchasing.view','采购','查看采购单','查看采购单及明细。',60),
 ('purchasing.create','采购','建立采购单','建立及按供应商生成内部采购单。',61),
 ('purchasing.edit','采购','编辑采购单','编辑未完成的采购单。',62),
 ('purchasing.cancel','采购','取消采购单','取消尚未完成的采购单。',63),
 ('receiving.view','收货','查看收货','查看收货记录。',70),
 ('receiving.create','收货','收货入库','登记收货并更新库存。',71),
 ('stock.movements.view','库存','查看库存流水','查看库存变动记录。',80),
 ('stock.movements.adjust','库存','登记损耗','登记损耗等获准库存变动。',81),
 ('stock.counts.view','盘点','查看盘点','查看盘点记录及模板。',90),
 ('stock.counts.create','盘点','建立盘点','建立盘点草稿。',91),
 ('stock.counts.post','盘点','确认盘点','审核并过账盘点差异。',92),
 ('stock.transfers.view','调拨','查看调拨','查看仓库间调拨记录。',100),
 ('stock.transfers.create','调拨','建立调拨','建立仓库间调拨单。',101),
 ('recipes.view','配方','查看销售配方','查看销售 SKU 和原材料 BOM。',110),
 ('recipes.manage','配方','管理销售配方','新增、修改销售配方。',111),
 ('sales.mappings.view','销售结单','查看 SKU 映射','查看 POS SKU 与配方映射。',120),
 ('sales.mappings.manage','销售结单','管理 SKU 映射','新增、删除 POS SKU 映射。',121),
 ('sales.closeouts.view','销售结单','查看每日结单','查看每日 POS 结单和扣料记录。',122),
 ('sales.closeouts.import','销售结单','导入每日结单','导入 POS 每日销售 CSV 并扣减配方原料。',123),
 ('sales.closeouts.reverse','销售结单','冲销每日结单','冲销已过账销售结单。',124),
 ('weekly_targets.view','目标库存','查看七天目标','查看每周每日目标库存。',130),
 ('weekly_targets.manage','目标库存','管理七天目标','修改每周每日目标库存。',131),
 ('supplier_returns.view','采购退货','查看采购退货','查看供应商退货记录。',140),
 ('supplier_returns.create','采购退货','建立采购退货','建立及过账采购退货。',141),
 ('finance.ap.view','财务','查看供应商应付','查看供应商应付及发票。',150),
 ('finance.ap.pay','财务','登记供应商付款','登记供应商付款及发票分配。',151),
 ('finance.expenses.view','财务','查看支出','查看支出记录。',160),
 ('finance.expenses.manage','财务','管理支出','登记支出。',161),
 ('finance.accounts.view','财务','查看账户','查看现金、银行及账户流水。',170),
 ('finance.accounts.manage','财务','管理账户','新增账户、登记收支及对账。',171),
 ('finance.costs.view','成本','查看采购成本','查看货品成本、采购单价和库存估值。',180),
 ('reports.view','报表','查看报表','查看经营报表和库存对账。',190),
 ('audit.view','审计','查看操作日志','查看用户操作审计记录。',200);

-- Map any already-created legacy accounts to a matching position.
INSERT OR IGNORE INTO app_user_positions(user_id,position_id)
SELECT u.id,p.id
FROM app_users u
JOIN app_positions p ON p.code=CASE WHEN u.role='owner' THEN 'owner' WHEN u.role='manager' THEN 'manager' ELSE 'cashier' END;

-- Safe starter permissions for the built-in positions. The owner always has full access in the Worker.
INSERT OR IGNORE INTO app_position_permissions(position_id,permission_code)
SELECT p.id, x.permission_code
FROM app_positions p
JOIN (
 SELECT 'manager' position_code, 'dashboard.view' permission_code UNION ALL
 SELECT 'manager','items.view' UNION ALL SELECT 'manager','items.create' UNION ALL SELECT 'manager','items.edit' UNION ALL
 SELECT 'manager','suppliers.view' UNION ALL SELECT 'manager','suppliers.manage' UNION ALL
 SELECT 'manager','locations.view' UNION ALL SELECT 'manager','reorder.view' UNION ALL
 SELECT 'manager','purchasing.view' UNION ALL SELECT 'manager','purchasing.create' UNION ALL SELECT 'manager','purchasing.edit' UNION ALL SELECT 'manager','purchasing.cancel' UNION ALL
 SELECT 'manager','receiving.view' UNION ALL SELECT 'manager','receiving.create' UNION ALL
 SELECT 'manager','stock.movements.view' UNION ALL SELECT 'manager','stock.movements.adjust' UNION ALL
 SELECT 'manager','stock.counts.view' UNION ALL SELECT 'manager','stock.counts.create' UNION ALL SELECT 'manager','stock.counts.post' UNION ALL
 SELECT 'manager','stock.transfers.view' UNION ALL SELECT 'manager','stock.transfers.create' UNION ALL
 SELECT 'manager','recipes.view' UNION ALL SELECT 'manager','recipes.manage' UNION ALL
 SELECT 'manager','sales.mappings.view' UNION ALL SELECT 'manager','sales.mappings.manage' UNION ALL
 SELECT 'manager','sales.closeouts.view' UNION ALL SELECT 'manager','sales.closeouts.import' UNION ALL SELECT 'manager','sales.closeouts.reverse' UNION ALL
 SELECT 'manager','weekly_targets.view' UNION ALL SELECT 'manager','weekly_targets.manage' UNION ALL
 SELECT 'manager','supplier_returns.view' UNION ALL SELECT 'manager','supplier_returns.create' UNION ALL
 SELECT 'manager','finance.ap.view' UNION ALL SELECT 'manager','reports.view' UNION ALL SELECT 'manager','audit.view' UNION ALL
 SELECT 'manager','finance.costs.view' UNION ALL SELECT 'manager','dashboard.financials.view' UNION ALL
 SELECT 'cashier','dashboard.view' UNION ALL SELECT 'cashier','items.view' UNION ALL SELECT 'cashier','suppliers.view'
) x ON x.position_code=p.code
WHERE p.code IN ('manager','cashier');

-- Enforce a single highest-privilege account at the database layer as well as the API.
-- If legacy data already contains multiple owners, this migration intentionally fails
-- so the records can be reviewed instead of silently choosing or deleting an owner.
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_single_owner
ON app_users(role) WHERE role = 'owner';

CREATE TRIGGER IF NOT EXISTS trg_app_users_prevent_owner_escalation
BEFORE UPDATE OF role ON app_users
WHEN OLD.role <> 'owner' AND NEW.role = 'owner'
BEGIN
  SELECT RAISE(ABORT,'最高权限老板账号只能通过首次初始化创建');
END;

CREATE TRIGGER IF NOT EXISTS trg_app_users_prevent_owner_demotion
BEFORE UPDATE OF role ON app_users
WHEN OLD.role = 'owner' AND NEW.role <> 'owner'
BEGIN
  SELECT RAISE(ABORT,'最高权限老板账号不可降级');
END;

CREATE TRIGGER IF NOT EXISTS trg_app_users_prevent_owner_delete
BEFORE DELETE ON app_users
WHEN OLD.role = 'owner'
BEGIN
  SELECT RAISE(ABORT,'最高权限老板账号不可删除');
END;
