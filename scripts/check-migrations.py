#!/usr/bin/env python3
"""SQLite migration and key-trigger smoke test; does not connect to Cloudflare."""
import pathlib, sqlite3
root = pathlib.Path(__file__).resolve().parents[1]
db = sqlite3.connect(':memory:')
db.execute('PRAGMA foreign_keys=ON')
for migration in sorted((root/'migrations').glob('*.sql')):
    db.executescript(migration.read_text(encoding='utf-8'))
    print(f'OK migration syntax: {migration.name}')

# Basic seed rows allow trigger checks.
db.execute("INSERT INTO suppliers(name) VALUES('Test Supplier')")
db.execute("INSERT INTO items(sku,name,base_unit) VALUES('TEST-001','Test item','pcs')")
db.execute("INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(1,1,5)")
db.execute("INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,reason) VALUES(1,1,'opening',5,'test')")

# Append-only stock ledger.
for sql in ["UPDATE stock_movements SET reason='changed' WHERE id=1", "DELETE FROM stock_movements WHERE id=1"]:
    try:
        db.execute(sql)
        raise AssertionError('stock_movements mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
print('OK stock ledger append-only triggers')

# Prevent negative stock balances.
try:
    db.execute('UPDATE stock_balances SET quantity=-1 WHERE item_id=1 AND location_id=1')
    raise AssertionError('negative balance unexpectedly succeeded')
except sqlite3.IntegrityError:
    pass
print('OK non-negative stock balance triggers')

# First-owner bootstrap lock is a one-row immutable singleton. A previously
# initialized database may already contain the singleton row.
db.execute("INSERT OR IGNORE INTO app_bootstrap_lock(id,initialized_by) VALUES(1,'owner')")
assert db.execute('SELECT COUNT(*) FROM app_bootstrap_lock').fetchone()[0] == 1
try:
    db.execute("INSERT INTO app_bootstrap_lock(id,initialized_by) VALUES(1,'attacker')")
    raise AssertionError('bootstrap singleton lock accepted a second owner')
except sqlite3.IntegrityError:
    pass
try:
    db.execute('DELETE FROM app_bootstrap_lock WHERE id=1')
    raise AssertionError('bootstrap lock deletion unexpectedly succeeded')
except sqlite3.IntegrityError:
    pass
print('OK immutable singleton bootstrap guard')

# Active closeout unique key prevents same source/date/location double posting.
db.execute("INSERT INTO recipes(sku,name) VALUES('F001','Chicken Rice')")
db.execute("INSERT INTO daily_sales_batches(batch_no,source,sale_date,location_id,status) VALUES('SC-1','POS','2026-12-14',1,'posted')")
try:
    db.execute("INSERT INTO daily_sales_batches(batch_no,source,sale_date,location_id,status) VALUES('SC-2','POS','2026-12-14',1,'pending')")
    raise AssertionError('duplicate active daily closeout unexpectedly succeeded')
except sqlite3.IntegrityError:
    pass
print('OK active daily sales batch uniqueness')

# AP allocations must connect valid payment to same-supplier invoice and not over-allocate.
db.execute("INSERT INTO ap_entries(supplier_id,entry_type,entry_no,amount_cents) VALUES(1,'invoice','INV-1',10000)")
db.execute("INSERT INTO ap_entries(supplier_id,entry_type,entry_no,amount_cents) VALUES(1,'payment','PAY-1',5000)")
db.execute("INSERT INTO ap_allocations(payment_entry_id,invoice_entry_id,amount_cents) VALUES(2,1,5000)")
try:
    db.execute("INSERT INTO ap_allocations(payment_entry_id,invoice_entry_id,amount_cents) VALUES(2,1,1)")
    raise AssertionError('over-allocation unexpectedly succeeded')
except sqlite3.IntegrityError:
    pass
print('OK AP allocation validation')

print('PASS SQLite migration and schema smoke tests')

# Supplier names are normalized for new writes; legacy duplicates do not make
# the migration fail, but new duplicate variants are blocked.
try:
    db.execute("INSERT INTO suppliers(name) VALUES('  test supplier  ')")
    raise AssertionError('case/space-insensitive duplicate supplier unexpectedly succeeded')
except sqlite3.IntegrityError:
    pass
print('OK supplier duplicate guard')

# Daily sales records can be posted and reversed, but their source evidence is immutable.
db.execute("INSERT INTO recipes(sku,name) VALUES('F002','Test recipe')")
db.execute("INSERT INTO daily_sales_batches(batch_no,source,sale_date,location_id,status) VALUES('SC-IMM','POS2','2026-12-14',1,'pending')")
db.execute("UPDATE daily_sales_batches SET status='posted',posted_at=CURRENT_TIMESTAMP WHERE batch_no='SC-IMM'")
batch_id = db.execute("SELECT id FROM daily_sales_batches WHERE batch_no='SC-IMM'").fetchone()[0]
db.execute("INSERT INTO daily_sales_lines(batch_id,pos_sku,recipe_id,product_name_snapshot,quantity,total_cents,recipe_snapshot_json) VALUES(?, 'F002', 2, 'Test recipe', 1, 100, '[]')", (batch_id,))
for sql in ["UPDATE daily_sales_batches SET total_sales_cents=999 WHERE id=?", "DELETE FROM daily_sales_batches WHERE id=?"]:
    try:
        db.execute(sql, (batch_id,))
        raise AssertionError('posted sales batch mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
for sql in ["UPDATE daily_sales_lines SET quantity=2 WHERE batch_id=?", "DELETE FROM daily_sales_lines WHERE batch_id=?"]:
    try:
        db.execute(sql, (batch_id,))
        raise AssertionError('sales line mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
db.execute("UPDATE daily_sales_batches SET status='reversed',reverse_reason='test reversal',reverse_idempotency_key='reversal-1',reversed_at=CURRENT_TIMESTAMP WHERE id=?", (batch_id,))
print('OK daily sales posting/reversal and immutable evidence')

# Posted receipts are immutable; the pending -> posted transition is permitted.
db.execute("INSERT INTO purchase_orders(po_number,supplier_id,status) VALUES('PO-IMM',1,'draft')")
po_id = db.execute("SELECT id FROM purchase_orders WHERE po_number='PO-IMM'").fetchone()[0]
db.execute("INSERT INTO purchase_order_items(purchase_order_id,item_id,ordered_qty,received_qty,unit_cost_cents,line_total_cents) VALUES(?,?,1,0,100,100)", (po_id,1))
po_line_id = db.execute("SELECT id FROM purchase_order_items WHERE purchase_order_id=?",(po_id,)).fetchone()[0]
db.execute("INSERT INTO purchase_receipts(receipt_no,idempotency_key,purchase_order_id,location_id,status) VALUES('GRN-IMM','grn-imm',?,1,'pending')", (po_id,))
receipt_id = db.execute("SELECT id FROM purchase_receipts WHERE receipt_no='GRN-IMM'").fetchone()[0]
db.execute("INSERT INTO purchase_receipt_lines(receipt_id,purchase_order_item_id,item_id,received_qty,unit_cost_cents) VALUES(?,?,1,1,100)", (receipt_id,po_line_id))
db.execute("UPDATE purchase_receipts SET status='posted',posted_at=CURRENT_TIMESTAMP WHERE id=?", (receipt_id,))
for sql in ["UPDATE purchase_receipts SET notes='changed' WHERE id=?", "DELETE FROM purchase_receipts WHERE id=?", "UPDATE purchase_receipt_lines SET received_qty=2 WHERE receipt_id=?", "DELETE FROM purchase_receipt_lines WHERE receipt_id=?"]:
    try:
        db.execute(sql, (receipt_id,))
        raise AssertionError('posted receipt mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
print('OK posted receipt immutable evidence')

# Financial ledger entries allow only reconciliation state changes.
account_id = db.execute("SELECT id FROM finance_accounts ORDER BY id LIMIT 1").fetchone()[0]
db.execute("INSERT INTO finance_transactions(account_id,direction,amount_cents,category) VALUES(?,'out',100,'test')", (account_id,))
tx_id = db.execute("SELECT last_insert_rowid()").fetchone()[0]
db.execute("UPDATE finance_transactions SET reconciled=1 WHERE id=?", (tx_id,))
for sql in ["UPDATE finance_transactions SET amount_cents=200 WHERE id=?", "DELETE FROM finance_transactions WHERE id=?"]:
    try:
        db.execute(sql, (tx_id,))
        raise AssertionError('financial transaction mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
print('OK financial transaction immutable fields')

# Expenses and cost history are append-only evidence.
db.execute("INSERT INTO expenses(category,description,amount_cents) VALUES('test','test expense',100)")
expense_id = db.execute("SELECT last_insert_rowid()").fetchone()[0]
for sql in ["UPDATE expenses SET amount_cents=200 WHERE id=?", "DELETE FROM expenses WHERE id=?"]:
    try:
        db.execute(sql, (expense_id,))
        raise AssertionError('expense mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
db.execute("INSERT INTO item_cost_history(item_id,unit_cost_cents) VALUES(1,100)")
cost_id = db.execute("SELECT last_insert_rowid()").fetchone()[0]
for sql in ["UPDATE item_cost_history SET unit_cost_cents=200 WHERE id=?", "DELETE FROM item_cost_history WHERE id=?"]:
    try:
        db.execute(sql, (cost_id,))
        raise AssertionError('cost history mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
print('OK append-only expense and cost history')

# Posted count lines and transfer evidence are immutable.
db.execute("INSERT INTO stock_counts(count_number,location_id,status) VALUES('CNT-IMM',1,'draft')")
count_id = db.execute("SELECT id FROM stock_counts WHERE count_number='CNT-IMM'").fetchone()[0]
db.execute("INSERT INTO stock_count_items(stock_count_id,item_id,system_qty,counted_qty,variance_qty) VALUES(?,1,5,5,0)", (count_id,))
db.execute("UPDATE stock_counts SET status='posted' WHERE id=?", (count_id,))
try:
    db.execute("UPDATE stock_count_items SET counted_qty=4 WHERE stock_count_id=?", (count_id,))
    raise AssertionError('posted count line mutation unexpectedly succeeded')
except sqlite3.IntegrityError:
    pass
db.execute("INSERT INTO locations(name,location_type) VALUES('Second Store','warehouse')")
db.execute("INSERT INTO stock_transfers(transfer_no,from_location_id,to_location_id,status) VALUES('TRF-IMM',1,2,'posted')")
transfer_id = db.execute("SELECT id FROM stock_transfers WHERE transfer_no='TRF-IMM'").fetchone()[0]
db.execute("INSERT INTO stock_transfer_lines(transfer_id,item_id,quantity) VALUES(?,1,1)", (transfer_id,))
for sql in ["UPDATE stock_transfers SET notes='changed' WHERE id=?", "DELETE FROM stock_transfers WHERE id=?", "UPDATE stock_transfer_lines SET quantity=2 WHERE transfer_id=?", "DELETE FROM stock_transfer_lines WHERE transfer_id=?"]:
    try:
        db.execute(sql, (transfer_id,))
        raise AssertionError('posted transfer mutation unexpectedly succeeded')
    except sqlite3.IntegrityError:
        pass
print('OK posted stock count and transfer immutable evidence')
