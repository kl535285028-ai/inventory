PRAGMA foreign_keys = ON;

-- Keep supplier names unique for new writes without failing an upgrade when
-- an older database already contains duplicate supplier rows. Existing
-- duplicates must be reviewed using the preflight query in DEPLOYMENT_CHECKLIST.md.
CREATE TRIGGER IF NOT EXISTS trg_suppliers_name_unique_insert
BEFORE INSERT ON suppliers
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM suppliers
    WHERE lower(trim(name)) = lower(trim(NEW.name))
  ) THEN RAISE(ABORT,'供应商名称已存在（忽略大小写及首尾空格）') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_suppliers_name_unique_update
BEFORE UPDATE OF name ON suppliers
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM suppliers
    WHERE id <> OLD.id AND lower(trim(name)) = lower(trim(NEW.name))
  ) THEN RAISE(ABORT,'供应商名称已存在（忽略大小写及首尾空格）') END;
END;

-- Posted source documents are historical evidence. Only the specific
-- posted -> reversed transition is permitted for a daily sales batch.
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_batch_header_immutable
BEFORE UPDATE OF batch_no,source,sale_date,location_id,file_name,row_count,product_count,total_quantity,total_sales_cents,imported_by,created_at,posted_at
ON daily_sales_batches
WHEN OLD.status IN ('posted','reversed')
BEGIN
  SELECT RAISE(ABORT,'已过账销售结单的原始资料不可修改');
END;
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_batch_status_guard
BEFORE UPDATE OF status,reverse_reason,reverse_idempotency_key,reversed_at
ON daily_sales_batches
WHEN NOT ((OLD.status='pending' AND NEW.status='posted')
          OR (OLD.status='posted' AND NEW.status='reversed'
              AND NEW.reverse_reason IS NOT NULL
              AND NEW.reverse_idempotency_key IS NOT NULL
              AND NEW.reversed_at IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT,'销售结单只能从已过账状态冲销一次');
END;
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_batch_delete_guard
BEFORE DELETE ON daily_sales_batches
BEGIN
  SELECT RAISE(ABORT,'销售结单历史不可删除');
END;
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_lines_immutable_update
BEFORE UPDATE ON daily_sales_lines BEGIN SELECT RAISE(ABORT,'销售结单明细不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_lines_immutable_delete
BEFORE DELETE ON daily_sales_lines BEGIN SELECT RAISE(ABORT,'销售结单明细不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_consumptions_immutable_update
BEFORE UPDATE ON daily_sales_consumptions BEGIN SELECT RAISE(ABORT,'销售原材料消耗流水不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_daily_sales_consumptions_immutable_delete
BEFORE DELETE ON daily_sales_consumptions BEGIN SELECT RAISE(ABORT,'销售原材料消耗流水不可删除'); END;

-- Receipt data is append-only. The header may be changed from pending to
-- posted during the same atomic receipt transaction, but not afterwards.
CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_posted_immutable_update
BEFORE UPDATE ON purchase_receipts
WHEN OLD.status='posted'
BEGIN SELECT RAISE(ABORT,'已过账收货单不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_delete_guard
BEFORE DELETE ON purchase_receipts BEGIN SELECT RAISE(ABORT,'收货单历史不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_lines_immutable_update
BEFORE UPDATE ON purchase_receipt_lines BEGIN SELECT RAISE(ABORT,'收货单明细不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_purchase_receipt_lines_immutable_delete
BEFORE DELETE ON purchase_receipt_lines BEGIN SELECT RAISE(ABORT,'收货单明细不可删除'); END;

-- Supplier returns are posted atomically. Once posted, only a new correcting
-- credit/debit document can be used; the source return cannot be rewritten.
CREATE TRIGGER IF NOT EXISTS trg_supplier_return_posted_immutable_update
BEFORE UPDATE ON supplier_returns
WHEN OLD.status='posted'
BEGIN SELECT RAISE(ABORT,'已过账采购退货单不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_supplier_return_delete_guard
BEFORE DELETE ON supplier_returns BEGIN SELECT RAISE(ABORT,'采购退货历史不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_supplier_return_lines_immutable_update
BEFORE UPDATE ON supplier_return_lines BEGIN SELECT RAISE(ABORT,'采购退货明细不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_supplier_return_lines_immutable_delete
BEFORE DELETE ON supplier_return_lines BEGIN SELECT RAISE(ABORT,'采购退货明细不可删除'); END;

-- Transfers are inserted as posted transactions within one atomic batch.
CREATE TRIGGER IF NOT EXISTS trg_stock_transfer_header_immutable_update
BEFORE UPDATE ON stock_transfers BEGIN SELECT RAISE(ABORT,'已建立的库存调拨单不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_transfer_header_immutable_delete
BEFORE DELETE ON stock_transfers BEGIN SELECT RAISE(ABORT,'库存调拨历史不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_transfer_lines_immutable_update
BEFORE UPDATE ON stock_transfer_lines BEGIN SELECT RAISE(ABORT,'库存调拨明细不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_transfer_lines_immutable_delete
BEFORE DELETE ON stock_transfer_lines BEGIN SELECT RAISE(ABORT,'库存调拨明细不可删除'); END;

-- Count sheets are editable while draft. Once posted, the count header and
-- count lines become immutable evidence of the stock adjustment.
CREATE TRIGGER IF NOT EXISTS trg_stock_count_posted_immutable_update
BEFORE UPDATE ON stock_counts
WHEN OLD.status='posted'
BEGIN SELECT RAISE(ABORT,'已过账盘点单不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_count_posted_delete_guard
BEFORE DELETE ON stock_counts
WHEN OLD.status='posted'
BEGIN SELECT RAISE(ABORT,'已过账盘点单不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_count_lines_posted_immutable_update
BEFORE UPDATE ON stock_count_items
WHEN EXISTS (SELECT 1 FROM stock_counts c WHERE c.id=OLD.stock_count_id AND c.status='posted')
BEGIN SELECT RAISE(ABORT,'已过账盘点明细不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_stock_count_lines_posted_immutable_delete
BEFORE DELETE ON stock_count_items
WHEN EXISTS (SELECT 1 FROM stock_counts c WHERE c.id=OLD.stock_count_id AND c.status='posted')
BEGIN SELECT RAISE(ABORT,'已过账盘点明细不可删除'); END;

-- Financial transactions can only have their reconciliation flag changed.
-- All accounting fields remain immutable and transaction rows cannot be deleted.
CREATE TRIGGER IF NOT EXISTS trg_finance_transaction_fields_immutable
BEFORE UPDATE OF account_id,transaction_date,direction,amount_cents,category,description,reference_no,created_at,idempotency_key
ON finance_transactions
BEGIN SELECT RAISE(ABORT,'账户交易金额及业务内容不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_finance_transaction_delete_guard
BEFORE DELETE ON finance_transactions BEGIN SELECT RAISE(ABORT,'账户交易历史不可删除'); END;
CREATE TRIGGER IF NOT EXISTS trg_expenses_immutable_update
BEFORE UPDATE ON expenses BEGIN SELECT RAISE(ABORT,'支出记录不可修改，请新增更正记录'); END;
CREATE TRIGGER IF NOT EXISTS trg_expenses_immutable_delete
BEFORE DELETE ON expenses BEGIN SELECT RAISE(ABORT,'支出记录不可删除'); END;

-- Purchase price history is audit evidence.
CREATE TRIGGER IF NOT EXISTS trg_item_cost_history_immutable_update
BEFORE UPDATE ON item_cost_history BEGIN SELECT RAISE(ABORT,'采购成本历史不可修改'); END;
CREATE TRIGGER IF NOT EXISTS trg_item_cost_history_immutable_delete
BEFORE DELETE ON item_cost_history BEGIN SELECT RAISE(ABORT,'采购成本历史不可删除'); END;
