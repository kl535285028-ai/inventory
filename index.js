const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers });
const fail = (message, status = 400) => json({ error: message }, status);
const n = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;
const s = (v) => String(v ?? '').trim();
const actor = (b) => s(b?.actor || b?.performed_by || b?.created_by || b?.received_by || 'staff');
const audit = (db, who, action, type, id, details = {}) => db.prepare(
  'INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)'
).bind(who, action, type, id ?? null, JSON.stringify(details));
const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const one = (db, sql, ...args) => db.prepare(sql).bind(...args).first();

async function dashboard(db) {
  const [items, low, pending, value, poToday, waste, expenses] = await Promise.all([
    one(db, 'SELECT COUNT(*) n FROM items WHERE is_active=1'),
    one(db, `SELECT COUNT(*) n FROM items i LEFT JOIN (SELECT item_id,SUM(quantity) qty FROM stock_balances GROUP BY item_id) b ON b.item_id=i.id WHERE i.is_active=1 AND COALESCE(b.qty,0)<=i.min_stock`),
    one(db, "SELECT COUNT(*) n FROM purchase_orders WHERE status IN ('approved','ordered','part_received')"),
    one(db, 'SELECT COALESCE(SUM(b.quantity*i.last_unit_cost_cents),0) cents FROM stock_balances b JOIN items i ON i.id=b.item_id'),
    one(db, "SELECT COALESCE(SUM(subtotal_cents),0) cents FROM purchase_orders WHERE order_date=CURRENT_DATE AND status<>'cancelled'"),
    one(db, "SELECT COUNT(*) n FROM stock_movements WHERE movement_type='waste' AND date(created_at)=CURRENT_DATE"),
    one(db, "SELECT COALESCE(SUM(amount_cents),0) cents FROM expenses WHERE expense_date=CURRENT_DATE")
  ]);
  return { item_count: items.n, low_stock_count: low.n, pending_po_count: pending.n, stock_value_cents: value.cents, purchase_today_cents: poToday.cents, waste_today_count: waste.n, expenses_today_cents: expenses.cents };
}

async function movement(db, b) {
  const allowed = ['opening','purchase_receive','issue','waste','transfer_in','transfer_out','adjustment','return','sale'];
  const itemId = n(b.item_id), locId = n(b.location_id), qty = n(b.quantity);
  if (!itemId || !locId || !allowed.includes(b.movement_type) || qty === 0) throw new Error('请选择货品、仓库、有效变动类型和非零数量。');
  const signed = ['issue','waste','transfer_out','sale'].includes(b.movement_type) ? -Math.abs(qty) : (b.movement_type === 'adjustment' ? qty : Math.abs(qty));
  const current = await one(db, 'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?', itemId, locId);
  if (signed < 0 && n(current?.quantity) + signed < 0) throw new Error('库存不足，不能完成这笔出库。');
  const result = await db.prepare(`INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?)
    ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=stock_balances.quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP
    WHERE stock_balances.quantity+excluded.quantity >= 0`).bind(itemId, locId, signed).run();
  if (!result.meta.changes) throw new Error('库存不足，不能完成这笔出库。');
  const ins = await db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,batch_code,expiry_date,reason,performed_by)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(itemId, locId, b.movement_type, signed, n(b.unit_cost_cents), b.reference_type || null, b.reference_id || null, b.batch_code || null, b.expiry_date || null, b.reason || null, actor(b)).run();
  await audit(db, actor(b), 'stock_movement', 'item', itemId, { ...b, signed_quantity: signed });
  return { id: ins.meta.last_row_id, signed_quantity: signed };
}

async function api(request, env) {
  const db = env.DB, url = new URL(request.url), method = request.method;
  const path = url.pathname.replace(/^\/api/, '').replace(/\/$/, '') || '/';
  let b = {};
  if (['POST','PUT','PATCH'].includes(method)) { try { b = await request.json(); } catch { return fail('请求内容不是有效 JSON。'); } }
  if (method === 'GET' && path === '/health') return json({ ok: true, app: env.APP_NAME || 'Restaurant Mini ERP', time: new Date().toISOString() });
  if (method === 'GET' && path === '/dashboard') return json(await dashboard(db));

  if (path === '/items' && method === 'GET') return json(await rows(db, `SELECT i.*,c.name category_name,s.name supplier_name,COALESCE((SELECT SUM(quantity) FROM stock_balances WHERE item_id=i.id),0) current_stock FROM items i LEFT JOIN categories c ON c.id=i.category_id LEFT JOIN suppliers s ON s.id=i.default_supplier_id WHERE i.is_active=1 ORDER BY i.name`));
  if (path === '/items' && method === 'POST') {
    if (!s(b.name) || !s(b.base_unit)) return fail('货品名称和基本单位必填。');
    const r = await db.prepare(`INSERT INTO items(sku,name,category_id,base_unit,purchase_unit,purchase_to_base,min_stock,safety_stock,target_stock,default_supplier_id,storage_location,shelf_life_days,last_unit_cost_cents,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(s(b.sku)||null,s(b.name),n(b.category_id)||null,s(b.base_unit),s(b.purchase_unit)||null,n(b.purchase_to_base,1),n(b.min_stock),n(b.safety_stock),n(b.target_stock),n(b.default_supplier_id)||null,s(b.storage_location)||null,n(b.shelf_life_days)||null,Math.round(n(b.last_unit_cost_cents)),s(b.notes)||null).run();
    await audit(db, actor(b), 'create', 'item', r.meta.last_row_id, b); return json({ id:r.meta.last_row_id },201);
  }
  if (path.startsWith('/items/') && method === 'PUT') {
    const id=n(path.split('/')[2]);
    await db.prepare(`UPDATE items SET sku=?,name=?,category_id=?,base_unit=?,purchase_unit=?,purchase_to_base=?,min_stock=?,safety_stock=?,target_stock=?,default_supplier_id=?,storage_location=?,shelf_life_days=?,last_unit_cost_cents=?,notes=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(s(b.sku)||null,s(b.name),n(b.category_id)||null,s(b.base_unit),s(b.purchase_unit)||null,n(b.purchase_to_base,1),n(b.min_stock),n(b.safety_stock),n(b.target_stock),n(b.default_supplier_id)||null,s(b.storage_location)||null,n(b.shelf_life_days)||null,Math.round(n(b.last_unit_cost_cents)),s(b.notes)||null,id).run();
    await audit(db,actor(b),'update','item',id,b); return json({success:true});
  }
  if (path === '/categories' && method === 'GET') return json(await rows(db,'SELECT * FROM categories ORDER BY name'));
  if (path === '/categories' && method === 'POST') { if(!s(b.name))return fail('分类名称必填。'); const r=await db.prepare('INSERT INTO categories(name,description) VALUES(?,?)').bind(s(b.name),s(b.description)||null).run(); return json({id:r.meta.last_row_id},201); }
  if (path === '/suppliers' && method === 'GET') return json(await rows(db,'SELECT * FROM suppliers WHERE is_active=1 ORDER BY name'));
  if (path === '/suppliers' && method === 'POST') { if(!s(b.name))return fail('供应商名称必填。'); const r=await db.prepare('INSERT INTO suppliers(name,contact_person,phone,email,address,payment_terms,lead_time_days,notes) VALUES(?,?,?,?,?,?,?,?)').bind(s(b.name),s(b.contact_person)||null,s(b.phone)||null,s(b.email)||null,s(b.address)||null,s(b.payment_terms)||null,n(b.lead_time_days,1),s(b.notes)||null).run(); await audit(db,actor(b),'create','supplier',r.meta.last_row_id,b); return json({id:r.meta.last_row_id},201); }
  if (path === '/locations' && method === 'GET') return json(await rows(db,'SELECT * FROM locations WHERE is_active=1 ORDER BY name'));
  if (path === '/movements' && method === 'GET') return json(await rows(db,`SELECT m.*,i.name item_name,i.base_unit,l.name location_name FROM stock_movements m JOIN items i ON i.id=m.item_id JOIN locations l ON l.id=m.location_id ORDER BY m.created_at DESC LIMIT 500`));
  if (path === '/movements' && method === 'POST') { try { return json(await movement(db,b),201); } catch(e) { return fail(e.message); } }
  if (path === '/reorder' && method === 'GET') return json(await rows(db,`SELECT i.id,i.sku,i.name,i.base_unit,i.target_stock,i.min_stock,i.last_unit_cost_cents,s.name supplier_name,COALESCE(b.qty,0) current_stock,COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0) on_order,MAX(0,i.target_stock-COALESCE(b.qty,0)-(COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0))) suggested_qty FROM items i LEFT JOIN (SELECT item_id,SUM(quantity) qty FROM stock_balances GROUP BY item_id) b ON b.item_id=i.id LEFT JOIN (SELECT li.item_id,SUM(li.ordered_qty) ordered_qty,SUM(li.received_qty) received_qty FROM purchase_order_items li JOIN purchase_orders po ON po.id=li.purchase_order_id WHERE po.status IN ('approved','ordered','part_received') GROUP BY li.item_id) p ON p.item_id=i.id LEFT JOIN suppliers s ON s.id=i.default_supplier_id WHERE i.is_active=1 AND i.target_stock>COALESCE(b.qty,0)+(COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0)) ORDER BY s.name,i.name`));

  if (path === '/purchase-orders' && method === 'GET') return json(await rows(db,`SELECT p.*,s.name supplier_name,(SELECT COUNT(*) FROM purchase_order_items li WHERE li.purchase_order_id=p.id) line_count FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id ORDER BY p.created_at DESC LIMIT 300`));
  if (path === '/purchase-orders' && method === 'POST') {
    if(!n(b.supplier_id)||!Array.isArray(b.items)||!b.items.length)return fail('请选择供应商并添加采购货品。');
    const poNo=b.po_number||`PO-${new Date().toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomUUID().slice(0,5).toUpperCase()}`;
    const total=b.items.reduce((a,x)=>a+Math.round(n(x.quantity)*n(x.unit_cost_cents)),0);
    const p=await db.prepare(`INSERT INTO purchase_orders(po_number,supplier_id,status,expected_date,subtotal_cents,notes,created_by) VALUES(?,?,'ordered',?,?,?,?)`).bind(poNo,n(b.supplier_id),s(b.expected_date)||null,total,s(b.notes)||null,actor(b)).run();
    const stmts=[]; for(const x of b.items){if(n(x.quantity)<=0)continue;stmts.push(db.prepare('INSERT INTO purchase_order_items(purchase_order_id,item_id,ordered_qty,unit_cost_cents,line_total_cents) VALUES(?,?,?,?,?)').bind(p.meta.last_row_id,n(x.item_id),n(x.quantity),Math.round(n(x.unit_cost_cents)),Math.round(n(x.quantity)*n(x.unit_cost_cents))));}
    if(!stmts.length)return fail('采购数量必须大于零。'); await db.batch(stmts); await audit(db,actor(b),'create','purchase_order',p.meta.last_row_id,{poNo,total}); return json({id:p.meta.last_row_id,po_number:poNo,subtotal_cents:total},201);
  }
  if (path.startsWith('/purchase-orders/') && path.endsWith('/lines') && method === 'GET') { const id=n(path.split('/')[2]); return json(await rows(db,`SELECT li.*,i.name item_name,i.base_unit FROM purchase_order_items li JOIN items i ON i.id=li.item_id WHERE li.purchase_order_id=?`,id)); }
  if (path.startsWith('/purchase-orders/') && path.endsWith('/receive') && method === 'POST') {
    const id=n(path.split('/')[2]); if(!n(b.location_id)||!Array.isArray(b.lines)||!b.lines.length)return fail('请选择收货仓库并填写收货明细。');
    const stmts=[]; for(const line of b.lines){const q=n(line.quantity),li=await one(db,'SELECT * FROM purchase_order_items WHERE id=? AND purchase_order_id=?',n(line.purchase_order_item_id),id);if(!li||q<=0||q>li.ordered_qty-li.received_qty)return fail('收货数量无效，不能超过该采购行的未收数量。');
      stmts.push(db.prepare('UPDATE purchase_order_items SET received_qty=received_qty+? WHERE id=?').bind(q,li.id));
      stmts.push(db.prepare(`INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?) ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP`).bind(li.item_id,n(b.location_id),q));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,batch_code,expiry_date,reason,performed_by) VALUES(?,?,'purchase_receive',?,?,?,?,?,?,?,?)`).bind(li.item_id,n(b.location_id),q,li.unit_cost_cents,'purchase_order',id,s(line.batch_code)||null,s(line.expiry_date)||null,'采购单收货',actor(b)));
      stmts.push(db.prepare('UPDATE items SET last_unit_cost_cents=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(li.unit_cost_cents,li.item_id));
    }
    await db.batch(stmts); const remain=await one(db,'SELECT SUM(ordered_qty-received_qty) qty FROM purchase_order_items WHERE purchase_order_id=?',id); await db.prepare('UPDATE purchase_orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(n(remain.qty)<=0?'received':'part_received',id).run(); await audit(db,actor(b),'receive','purchase_order',id,b); return json({success:true,remaining_qty:remain.qty});
  }
  if (path === '/stock-counts' && method === 'GET') return json(await rows(db,`SELECT c.*,l.name location_name,(SELECT COUNT(*) FROM stock_count_items ci WHERE ci.stock_count_id=c.id) line_count FROM stock_counts c JOIN locations l ON l.id=c.location_id ORDER BY c.created_at DESC LIMIT 200`));
  if (path === '/stock-counts' && method === 'POST') {
    if(!n(b.location_id)||!Array.isArray(b.lines)||!b.lines.length)return fail('盘点仓库和盘点明细必填。'); const no=`SC-${Date.now()}`;
    const c=await db.prepare('INSERT INTO stock_counts(count_number,location_id,status,counted_by,notes) VALUES(?,? ,\'draft\',?,?)').bind(no,n(b.location_id),actor(b),s(b.notes)||null).run(); const stmts=[];
    for(const x of b.lines){if(n(x.counted_qty)<0)return fail('实盘数量不能小于零。');const bal=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',n(x.item_id),n(b.location_id));const sys=n(bal?.quantity);const counted=n(x.counted_qty);stmts.push(db.prepare('INSERT INTO stock_count_items(stock_count_id,item_id,system_qty,counted_qty,variance_qty) VALUES(?,?,?,?,?)').bind(c.meta.last_row_id,n(x.item_id),sys,counted,counted-sys));}
    await db.batch(stmts); await audit(db,actor(b),'create','stock_count',c.meta.last_row_id,b); return json({id:c.meta.last_row_id,count_number:no},201);
  }
  if (path.startsWith('/stock-counts/') && path.endsWith('/post') && method === 'POST') {
    const id=n(path.split('/')[2]), c=await one(db,'SELECT * FROM stock_counts WHERE id=? AND status=\'draft\'',id); if(!c)return fail('找不到可过账的盘点单。'); const lines=await rows(db,'SELECT * FROM stock_count_items WHERE stock_count_id=?',id); const stmts=[];
    for(const x of lines){if(x.variance_qty===0)continue;stmts.push(db.prepare(`INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?) ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=excluded.quantity,updated_at=CURRENT_TIMESTAMP`).bind(x.item_id,c.location_id,x.counted_qty));stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,reason,performed_by,reference_type,reference_id) VALUES(?,?,'adjustment',?,?,?,'stock_count',?)`).bind(x.item_id,c.location_id,x.variance_qty,'盘点调整',actor(b),id));}
    await db.batch(stmts); await db.prepare('UPDATE stock_counts SET status=\'posted\',counted_at=CURRENT_TIMESTAMP WHERE id=?').bind(id).run(); await audit(db,actor(b),'post','stock_count',id,{}); return json({success:true,adjusted_lines:lines.filter(x=>x.variance_qty!==0).length});
  }
  if (path === '/recipes' && method === 'GET') return json(await rows(db,`SELECT r.*,COUNT(rl.id) ingredient_count FROM recipes r LEFT JOIN recipe_lines rl ON rl.recipe_id=r.id WHERE r.is_active=1 GROUP BY r.id ORDER BY r.name`));
  if (path === '/recipes' && method === 'POST') {
    if(!s(b.name)||!Array.isArray(b.lines)||!b.lines.length)return fail('菜品名称及配方原料必填。'); const r=await db.prepare('INSERT INTO recipes(sku,name,selling_price_cents) VALUES(?,?,?)').bind(s(b.sku)||null,s(b.name),Math.round(n(b.selling_price_cents))).run(); const stmts=b.lines.map(x=>db.prepare('INSERT INTO recipe_lines(recipe_id,item_id,quantity) VALUES(?,?,?)').bind(r.meta.last_row_id,n(x.item_id),n(x.quantity))); await db.batch(stmts); await audit(db,actor(b),'create','recipe',r.meta.last_row_id,b); return json({id:r.meta.last_row_id},201);
  }
  if (path === '/sales/import' && method === 'POST') {
    if(!s(b.external_order_id)||!Array.isArray(b.lines)||!b.lines.length||!n(b.location_id))return fail('订单编号、销售明细和扣库存仓库必填。');
    const exists=await one(db,'SELECT id FROM sales_orders WHERE external_order_id=?',s(b.external_order_id)); if(exists)return json({success:true,duplicate:true,sales_order_id:exists.id});
    const prepared=[]; const required=new Map();
    for(const line of b.lines){const recipe=await one(db,'SELECT * FROM recipes WHERE id=?',n(line.recipe_id));if(!recipe||n(line.quantity)<=0)return fail('订单包含不存在的菜品或无效数量。');const ingredients=await rows(db,'SELECT * FROM recipe_lines WHERE recipe_id=?',recipe.id);prepared.push({line,recipe,ingredients});for(const ing of ingredients)required.set(ing.item_id,(required.get(ing.item_id)||0)+ing.quantity*n(line.quantity));}
    for(const [itemId,qty] of required){const bal=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',itemId,n(b.location_id));if(n(bal?.quantity)<qty)return fail(`原材料库存不足（货品编号 ${itemId}），订单未导入。`);}
    const sale=await db.prepare('INSERT INTO sales_orders(source,external_order_id,total_cents) VALUES(?,?,?)').bind(s(b.source)||'manual',s(b.external_order_id),Math.round(n(b.total_cents))).run(); const stmts=[]; const updateIndexes=[];
    for(const x of prepared){stmts.push(db.prepare('INSERT INTO sales_order_lines(sales_order_id,recipe_id,quantity,unit_price_cents) VALUES(?,?,?,?)').bind(sale.meta.last_row_id,x.recipe.id,n(x.line.quantity),n(x.line.unit_price_cents,x.recipe.selling_price_cents)));for(const ing of x.ingredients){const item=await one(db,'SELECT last_unit_cost_cents FROM items WHERE id=?',ing.item_id);const used=ing.quantity*n(x.line.quantity);updateIndexes.push(stmts.length);stmts.push(db.prepare(`UPDATE stock_balances SET quantity=quantity-?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND location_id=? AND quantity>=?`).bind(used,ing.item_id,n(b.location_id),used));stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,reason,performed_by) VALUES(?,?,'issue',?,?,?,?,?,?)`).bind(ing.item_id,n(b.location_id),-used,item.last_unit_cost_cents,'sales_order',sale.meta.last_row_id,`销售扣料：${x.recipe.name}`,actor(b)));}}
    const result=await db.batch(stmts); if(updateIndexes.some(i=>result[i]?.meta?.changes===0))return fail('库存已发生变化，销售订单未能完成扣料，请重新核对库存。'); await audit(db,actor(b),'import_sale','sales_order',sale.meta.last_row_id,b); return json({success:true,sales_order_id:sale.meta.last_row_id},201);
  }
  if (path === '/expenses' && method === 'GET') return json(await rows(db,`SELECT e.*,s.name supplier_name,a.name account_name FROM expenses e LEFT JOIN suppliers s ON s.id=e.supplier_id LEFT JOIN finance_accounts a ON a.id=e.payment_account_id ORDER BY e.expense_date DESC,e.id DESC LIMIT 300`));
  if (path === '/expenses' && method === 'POST') {
    if(!s(b.category)||!s(b.description)||n(b.amount_cents)<=0)return fail('支出类别、说明和金额必填。'); const r=await db.prepare('INSERT INTO expenses(expense_date,category,description,amount_cents,supplier_id,payment_account_id,status,reference_no,created_by) VALUES(?,?,?,?,?,?,?,?,?)').bind(s(b.expense_date)||new Date().toISOString().slice(0,10),s(b.category),s(b.description),Math.round(n(b.amount_cents)),n(b.supplier_id)||null,n(b.payment_account_id)||null,b.status==='unpaid'?'unpaid':'paid',s(b.reference_no)||null,actor(b)).run(); if(b.status!=='unpaid'&&n(b.payment_account_id)){await db.prepare(`INSERT INTO finance_transactions(account_id,direction,amount_cents,category,description,reference_no) VALUES(?,'out',?,?,?,?)`).bind(n(b.payment_account_id),Math.round(n(b.amount_cents)),s(b.category),s(b.description),s(b.reference_no)||null).run();} await audit(db,actor(b),'create','expense',r.meta.last_row_id,b); return json({id:r.meta.last_row_id},201);
  }
  if (path === '/accounts' && method === 'GET') return json(await rows(db,`SELECT a.*,a.opening_balance_cents+COALESCE(SUM(CASE WHEN t.direction='in' THEN t.amount_cents ELSE -t.amount_cents END),0) balance_cents FROM finance_accounts a LEFT JOIN finance_transactions t ON t.account_id=a.id WHERE a.is_active=1 GROUP BY a.id ORDER BY a.name`));
  if (path === '/accounts' && method === 'POST') { if(!s(b.name))return fail('账户名称必填。'); const r=await db.prepare('INSERT INTO finance_accounts(name,account_type,opening_balance_cents) VALUES(?,?,?)').bind(s(b.name),s(b.account_type)||'bank',Math.round(n(b.opening_balance_cents))).run(); return json({id:r.meta.last_row_id},201); }
  if (path === '/finance/transactions' && method === 'GET') return json(await rows(db,`SELECT t.*,a.name account_name FROM finance_transactions t JOIN finance_accounts a ON a.id=t.account_id ORDER BY t.transaction_date DESC,t.id DESC LIMIT 500`));
  if (path.startsWith('/finance/transactions/') && path.endsWith('/reconcile') && method === 'POST') { const id=n(path.split('/')[3]); const r=await db.prepare('UPDATE finance_transactions SET reconciled=1 WHERE id=?').bind(id).run(); if(!r.meta.changes)return fail('找不到这笔账户交易。',404); await audit(db,actor(b),'reconcile','finance_transaction',id,{}); return json({success:true}); }
  if (path === '/finance/transactions' && method === 'POST') { if(!n(b.account_id)||!['in','out'].includes(b.direction)||n(b.amount_cents)<=0)return fail('账户、收支方向和金额必填。'); const r=await db.prepare('INSERT INTO finance_transactions(account_id,transaction_date,direction,amount_cents,category,description,reference_no) VALUES(?,?,?,?,?,?,?)').bind(n(b.account_id),s(b.transaction_date)||new Date().toISOString().slice(0,10),b.direction,Math.round(n(b.amount_cents)),s(b.category)||'其他',s(b.description)||null,s(b.reference_no)||null).run(); await audit(db,actor(b),'create','finance_transaction',r.meta.last_row_id,b); return json({id:r.meta.last_row_id},201); }
  if (path === '/reports/summary' && method === 'GET') { const [purchases,expenses,waste,sales]=await Promise.all([one(db,"SELECT COALESCE(SUM(subtotal_cents),0) cents FROM purchase_orders WHERE status<>'cancelled' AND order_date BETWEEN date('now','start of month') AND date('now')"),one(db,"SELECT COALESCE(SUM(amount_cents),0) cents FROM expenses WHERE expense_date BETWEEN date('now','start of month') AND date('now')"),one(db,"SELECT COUNT(*) n FROM stock_movements WHERE movement_type='waste' AND date(created_at)>=date('now','start of month')"),one(db,"SELECT COUNT(*) n,COALESCE(SUM(total_cents),0) cents FROM sales_orders WHERE status='completed' AND date(order_date)>=date('now','start of month')")]);return json({purchase_cents:purchases.cents,expense_cents:expenses.cents,waste_count:waste.n,sales_count:sales.n,sales_cents:sales.cents}); }
  if (path === '/audit' && method === 'GET') return json(await rows(db,'SELECT * FROM audit_logs ORDER BY id DESC LIMIT 300'));
  return fail('找不到此 API。',404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      if (!env.DB) return fail('D1 数据库尚未绑定。',503);
      try { return await api(request,env); } catch(e) { console.error('ERP API error:', e); return json({error:'服务器处理失败，请检查 Worker 日志。'},500); }
    }
    return env.ASSETS.fetch(request);
  }
};
