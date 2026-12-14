# 正式部署与数据保护检查表

## A. 上线前检查（必须）

- [ ] 取得当前 GitHub `inventory` 仓库 main 分支最新代码；确认这个 ZIP 是基于该版本的正确底稿。
- [ ] 确认 Worker 实际名称、Worker URL、D1 数据库名称 / UUID、`DB` binding、`ASSETS` binding；不要根据本 ZIP 配置猜测线上资源。
- [ ] 导出完整 D1 备份（有真实业务数据，存放在安全位置，不上传公开 GitHub）：

  ```bash
  npx wrangler d1 export restaurant-mini-erp-db --remote --output=./backup-before-upgrade.sql
  ```

- [ ] 导出 schema：

  ```bash
  npx wrangler d1 export restaurant-mini-erp-db --remote --output=./d1-schema.sql --no-data
  ```

- [ ] 查看迁移状态：

  ```bash
  npx wrangler d1 migrations list restaurant-mini-erp-db --remote
  ```

- [ ] 检查 `_cf_KV` 中迁移追踪、线上 `sqlite_master`、表字段与索引。
- [ ] 确认 `0001_initial.sql`、`0002_erp_modules.sql` 已在该 D1 应用，并确认新增迁移的顺序及执行状态。
- [ ] 分别确认 `0003_commercial_inventory.sql`、`0004_bootstrap_guard.sql`、`0005_ledger_integrity.sql`、`0006_custom_positions_permissions.sql` 的远端迁移状态。若某一迁移已登记或其对象已由人工创建，绝不能重复执行；先逐项比对 schema 与迁移追踪记录。只有尚未执行且结构兼容的版本才可应用。
- [ ] 将完整备份复制到安全位置，并做本地导入恢复演练，至少能查询 items、stock_balances、stock_movements、purchase_orders、suppliers。

## B. 数据质量检查（必须）

在远端 D1 Console / Wrangler 执行只读查询并保存结果：

```sql
-- 重复 SKU（NULL SKU 除外）
SELECT sku, COUNT(*) AS n FROM items WHERE sku IS NOT NULL GROUP BY sku HAVING COUNT(*) > 1;

-- 当前库存与历史流水差异
SELECT b.item_id,b.location_id,b.quantity AS balance_qty,COALESCE(SUM(m.quantity),0) AS ledger_qty
FROM stock_balances b LEFT JOIN stock_movements m ON m.item_id=b.item_id AND m.location_id=b.location_id
GROUP BY b.item_id,b.location_id
HAVING ABS(b.quantity-COALESCE(SUM(m.quantity),0))>0.000001;

-- 空 SKU（上线前应补齐或明确不参与结单配方）
SELECT id,name FROM items WHERE sku IS NULL OR TRIM(sku)='';

-- 已有供应商名称重复
SELECT lower(trim(name)) AS supplier_key,COUNT(*) AS n
FROM suppliers GROUP BY lower(trim(name)) HAVING COUNT(*)>1;
```

如存在差异，不要直接让 migration 3 的 baseline 静默掩盖问题。先追查差异原因：期初余额、旧销售扣减、旧收货、历史导入、调整流水或多仓库遗漏。

## C. 迁移演练

- [ ] 在本地空库运行 0001–0006 全套迁移；`npm run check` 必须通过。
- [ ] 用远端备份恢复成单独的本地测试库；确保现有记录完整。
- [ ] 将尚未执行的 0003 / 0004 / 0005 / 0006 按顺序应用到测试副本，比较 migration 前后 items / suppliers / stock_balances 行数及汇总值。
- [ ] 检查迁移基准流水：`reference_type='migration_baseline'` 仅用于将升级前余额和新账本对齐；确认其数量等于原余额减去原流水总和。
- [ ] 在测试库走按供应商生成内部采购单（仅生成、不发送）、收货、配方、POS 销售导入、冲销、采购退货、付款、盘点和调拨完整流程。

## D. 生产发布顺序

1. 暂停员工对旧系统的库存写入，记录切换时间和当时账面库存。
2. 再导出一次完整 D1 备份。
3. 根据 migration list 确认只应用未执行且 schema 兼容的迁移。不要重跑 0001 / 0002。
4. 部署后端和静态前端代码。保留当前 Worker 名称与 D1 binding，不创建新 D1。
5. 初始化第一个老板用户；先设置 Secret：

   ```bash
   npx wrangler secret put BOOTSTRAP_ADMIN_PASSWORD
   ```

6. 完成第一次管理员初始化后，立即删除一次性 Secret：

   ```bash
   npx wrangler secret delete BOOTSTRAP_ADMIN_PASSWORD
   ```

7. 老板登录并改密码；进入「员工权限」创建职位、配置权限，再建立普通员工账号。最高权限老板账号只通过首次初始化创建。
8. 设定仓库、货品、基本单位、采购单位换算、默认供应商、每周目标库存。
9. 完善全部 POS SKU 映射和 BOM；运行配方测试 CSV，检查材料扣减是否正确。
10. 选一天做并行核对：POS 销售报表、理论配方消耗、库存账本、实物盘点。无差异解释前不切正式。
11. 先给老板与店长试用，再开放员工只读/允许范围。

## E. 回滚原则

- 代码问题：回滚 Worker 代码版本；保留 D1 新增表和迁移记录，不要随意 DROP 表或回滚旧数据。
- 业务误操作：使用系统反向单据（销售结单冲销、采购退货/贷项、盘点调整）更正并保留审计。
- 数据库结构问题：优先恢复到测试副本排错。生产 D1 恢复会影响恢复点之后的数据，必须由老板批准并再次备份。
- 不要用旧 ZIP 的 `wrangler.toml` 覆盖现有配置；不创建新数据库；不删除旧 Worker。

## F. 尚未验证的商业上线阻断项

- [ ] 实际 POS 结单样本与列映射确认。
- [ ] 逐个销售 SKU 完整配方（包括套餐、加料、赠品、退单、折扣/退款对库存的影响）确认。
- [ ] 真实线上 D1 schema 与 migration status 核对。
- [ ] 备份恢复演练成功。
- [ ] 至少一个完整营业日的库存核对通过。
- [ ] 老板 / 自定义职位 / 员工 API 权限越权测试通过；职位权限变更后立即生效。
- [ ] 两名员工并发提交同一收货 / 同一销售结单时只入账一次。
- [ ] 付款、贷项、供应商余额与现金/银行账户余额对得上。

## 账号与职位权限上线确认

- [ ] 0006 依赖 0003 的 `app_users`，并应在初始化老板账号前应用。
- [ ] 检查线上 `app_users` 是否已经存在多个 `role=owner`；如有，停止 0006，人工核实，不自动删除。
- [ ] 0006 建立单一老板账号唯一索引；后台不能新增第二个老板账号，也不能将员工提升为老板。
- [ ] 老板可在员工权限页面新增员工、职位并配置权限；至少用老板、店长、收银账号实测允许与拒绝的 API。
