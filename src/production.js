const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const bad = (message, status = 400, extra = {}) => json({ error: message, ...extra }, status);
const s = v => String(v ?? '').trim();
const n = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;
const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results || [];
const one = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
const auditStmt = (actor, action, type, id, details = {}) => ({ sql: `INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`, args: [actor, action, type, id ?? null, JSON.stringify(details)] });
const roundQty = q => Math.round((Number(q) + Number.EPSILON) * 1e6) / 1e6;
const isDate = v => { if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false; const d = new Date(v + 'T00:00:00Z'); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0,10) === v; };
const todayKL = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kuala_Lumpur',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const newNo = prefix => `${prefix}-${new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)}-${crypto.randomUUID().slice(0,6).toUpperCase()}`;

export async function handleProductionRoute({ db, method, path, body, auth }) {
  const actor = auth?.display_name || auth?.username || 'system';

  if (path === '/weekly-targets' && method === 'GET') {
    return json(await rows(db, `SELECT w.item_id,w.weekday,w.target_qty,i.sku,i.name,i.base_unit FROM weekly_stock_targets w JOIN items i ON i.id=w.item_id WHERE i.is_active=1 ORDER BY i.name,w.weekday`));
  }
  if (path === '/weekly-targets' && method === 'POST') {
    const targets = Array.isArray(body.targets) ? body.targets : [];
    if (!targets.length || targets.length > 1000) return bad('è¯·æä¾› 1â€“1000 é¡¹æ¯å‘¨ç›®æ ‡åº“å­˜ã€‚');
    const clean = [];
    for (const [i, t] of targets.entries()) {
      const itemId = n(t.item_id), weekday = n(t.weekday), qty = n(t.target_qty, NaN);
      if (!itemId || !Number.isInteger(weekday) || weekday < 1 || weekday > 7 || !Number.isFinite(qty) || qty < 0) return bad(`ç¬¬ ${i+1} é¡¹ï¼šè´§å“ã€æ˜ŸæœŸæˆ–ç›®æ ‡æ•°é‡æ— æ•ˆã€‚`);
      clean.push({ itemId, weekday, qty: roundQty(qty) });
    }
    const stmts = clean.map(t => db.prepare(`INSERT INTO weekly_stock_targets(item_id,weekday,target_qty,updated_by,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(item_id,weekday) DO UPDATE SET target_qty=excluded.target_qty,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`).bind(t.itemId,t.weekday,t.qty,auth.id));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor,'update_weekly_targets','items',JSON.stringify({count:clean.length})));
    await db.batch(stmts);
    return json({ success: true, updated: clean.length });
  }

  if (path === '/sales/mappings' && method === 'GET') {
    return json(await rows(db, `SELECT m.pos_sku,m.pos_product_name,m.recipe_id,r.sku recipe_sku,r.name recipe_name,m.is_active FROM pos_sku_mappings m JOIN recipes r ON r.id=m.recipe_id ORDER BY m.pos_sku`));
  }
  if (path === '/sales/mappings' && method === 'POST') {
    const sku = s(body.pos_sku), recipeId = n(body.recipe_id);
    if (!sku || !recipeId) return bad('POS å•†å“ SKU å’Œå¯¹åº”é”€å”®å•†å“é…æ–¹å¿…å¡«ã€‚');
    if (!(await one(db,'SELECT id FROM recipes WHERE id=? AND is_active=1',recipeId))) return bad('æ‰¾ä¸åˆ°å¯ç”¨ä¸­çš„é”€å”®å•†å“é…æ–¹ã€‚');
    await db.batch([
      db.prepare(`INSERT INTO pos_sku_mappings(pos_sku,recipe_id,pos_product_name,is_active,updated_at) VALUES(?,?,?,1,CURRENT_TIMESTAMP) ON CONFLICT(pos_sku) DO UPDATE SET recipe_id=excluded.recipe_id,pos_product_name=excluded.pos_product_name,is_active=1,updated_at=CURRENT_TIMESTAMP`).bind(sku,recipeId,s(body.pos_product_name)||null),
      db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor,'map_pos_sku','pos_sku_mapping',JSON.stringify({pos_sku:sku,recipe_id:recipeId}))
    ]);
    return json({ success: true });
  }
  if (path.startsWith('/sales/mappings/') && method === 'DELETE') {
    const sku = decodeURIComponent(path.slice('/sales/mappings/'.length));
    const existing = await one(db,'SELECT pos_sku FROM pos_sku_mappings WHERE pos_sku=? AND is_active=1',sku);
    if (!existing) return bad('æ‰¾ä¸åˆ°å¯ç”¨ä¸­çš„ POS SKU æ˜ å°„ã€‚',404);
    await db.batch([
      db.prepare('UPDATE pos_sku_mappings SET is_active=0,updated_at=CURRENT_TIMESTAMP WHERE pos_sku=? AND is_active=1').bind(sku),
      db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor,'deactivate_pos_sku_mapping','pos_sku_mapping',JSON.stringify({pos_sku:sku}))
    ]);
    return json({ success: true });
  }

  if (path === '/sales/batches' && method === 'GET') {
    return json(await rows(db, `SELECT b.*,l.name location_name,u.display_name imported_by_name FROM daily_sales_batches b JOIN locations l ON l.id=b.location_id LEFT JOIN app_users u ON u.id=b.imported_by ORDER BY b.sale_date DESC,b.id DESC LIMIT 200`));
  }
  if (path === '/sales/closeouts/import' && method === 'POST') {
    const source = (s(body.source) || 'POS').slice(0,80);
    const saleDate = s(body.sale_date);
    const locationId = n(body.location_id);
    const input = Array.isArray(body.lines) ? body.lines : [];
    if (!isDate(saleDate) || !locationId || !input.length || input.length > 20000) return bad('é”€å”®æ—¥æœŸã€åº“å­˜ä»“åº“å’Œ 1â€“20,000 è¡Œé”€å”®èµ„æ–™å¿…å¡«ã€‚');
    if (!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',locationId))) return bad('æ‰€é€‰ä»“åº“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const existing = await one(db,`SELECT id,batch_no,status FROM daily_sales_batches WHERE source=? AND sale_date=? AND location_id=? AND status='posted' ORDER BY id DESC LIMIT 1`,source,saleDate,locationId);
    if (existing) return json({ success:true,duplicate:true,batch_id:existing.id,batch_no:existing.batch_no,message:'è¯¥ POS æ¥æºä¸Žæ—¥æœŸå·²ç»è¿‡è´¦ã€‚è¯·å…ˆå†²é”€åŽŸç»“å•ï¼Œå†å¯¼å…¥æ›´æ­£æ–‡ä»¶ã€‚' });

    const grouped = new Map();
    for (const [idx, line] of input.entries()) {
      const sku = s(line.pos_sku || line.sku), qty = n(line.quantity,NaN), amount = n(line.total_cents,0);
      if (!sku || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(amount) || amount < 0) return bad(`é”€å”® CSV ç¬¬ ${idx+2} è¡Œï¼šå•†å“ SKUã€é”€å”®æ•°é‡æˆ–é‡‘é¢æ— æ•ˆã€‚`);
      const prev = grouped.get(sku) || { sku, quantity:0, total_cents:0, product_name:s(line.product_name) };
      prev.quantity = roundQty(prev.quantity + qty);
      prev.total_cents += Math.round(amount);
      if (!prev.product_name) prev.product_name = s(line.product_name);
      grouped.set(sku,prev);
    }
    const prepared = [], missing = [];
    for (const line of grouped.values()) {
      const mapped = await one(db, `SELECT r.* FROM pos_sku_mappings m JOIN recipes r ON r.id=m.recipe_id WHERE m.pos_sku=? AND m.is_active=1 AND r.is_active=1`,line.sku)
        || await one(db, `SELECT * FROM recipes WHERE sku=? AND is_active=1`,line.sku);
      if (!mapped) { missing.push({pos_sku:line.sku,product_name:line.product_name}); continue; }
      const ingredients = await rows(db,`SELECT rl.item_id,rl.quantity,i.sku,i.name,i.base_unit,i.last_unit_cost_cents,i.is_active FROM recipe_lines rl JOIN items i ON i.id=rl.item_id WHERE rl.recipe_id=? ORDER BY i.id`,mapped.id);
      if (!ingredients.length) { missing.push({pos_sku:line.sku,product_name:line.product_name||mapped.name,reason:'é…æ–¹æ²¡æœ‰åŽŸææ–™'}); continue; }
      const inactive = ingredients.filter(x => !x.is_active);
      if (inactive.length) { missing.push({pos_sku:line.sku,product_name:line.product_name||mapped.name,reason:'é…æ–¹åŒ…å«å·²åœç”¨åº“å­˜è´§å“',items:inactive.map(x=>({sku:x.sku,name:x.name}))}); continue; }
      prepared.push({ ...line, recipe:mapped, ingredients, snapshot:ingredients.map(x=>({item_id:x.item_id,sku:x.sku,name:x.name,quantity_per_sale:x.quantity,base_unit:x.base_unit})) });
    }
    if (missing.length) return bad('æœ‰é”€å”®å•†å“å°šæœªæ˜ å°„é…æ–¹ï¼Œç»“å•æ²¡æœ‰è¿‡è´¦ã€‚è¯·å…ˆå®Œå–„ SKU å¯¹ç…§å’Œé…æ–¹ã€‚',422,{unmapped:missing});

    const required = new Map();
    for (const line of prepared) for (const ing of line.ingredients) {
      const key = ing.item_id;
      required.set(key,roundQty((required.get(key)||0)+ing.quantity*line.quantity));
    }
    const shortages = [];
    for (const [itemId, qty] of required) {
      const item = await one(db,'SELECT i.sku,i.name,i.base_unit,COALESCE(b.quantity,0) quantity FROM items i LEFT JOIN stock_balances b ON b.item_id=i.id AND b.location_id=? WHERE i.id=?',locationId,itemId);
      if (!item || item.quantity + 1e-9 < qty) shortages.push({sku:item?.sku,name:item?.name,available:item?.quantity||0,required:qty,unit:item?.base_unit});
    }
    if (shortages.length) return bad('éƒ¨åˆ†åŽŸææ–™åº“å­˜ä¸è¶³ï¼Œæ•´æ‰¹é”€å”®ç»“å•æ²¡æœ‰æ‰£è´¦ã€‚',409,{shortages});

    const batchNo = newNo('SC');
    const stmts = [db.prepare(`INSERT INTO daily_sales_batches(batch_no,source,sale_date,location_id,file_name,row_count,product_count,total_quantity,total_sales_cents,status,imported_by) VALUES(?,?,?,?,?,?,?,?,?,'pending',?)`).bind(batchNo,source,saleDate,locationId,s(body.file_name)||null,input.length,prepared.length,prepared.reduce((a,x)=>a+x.quantity,0),prepared.reduce((a,x)=>a+x.total_cents,0),auth.id)];
    for (const line of prepared) {
      stmts.push(db.prepare(`INSERT INTO daily_sales_lines(batch_id,pos_sku,recipe_id,product_name_snapshot,quantity,total_cents,recipe_snapshot_json) SELECT id,?,?,?,?,?,? FROM daily_sales_batches WHERE batch_no=?`).bind(line.sku,line.recipe.id,line.product_name||line.recipe.name,line.quantity,line.total_cents,JSON.stringify(line.snapshot),batchNo));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));
      stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      for (const ing of line.ingredients) {
        stmts.push(db.prepare(`INSERT INTO daily_sales_consumptions(batch_id,sales_line_id,item_id,location_id,quantity,unit_cost_cents) SELECT b.id,sl.id,?,?,?,? FROM daily_sales_batches b JOIN daily_sales_lines sl ON sl.batch_id=b.id WHERE b.batch_no=? AND sl.pos_sku=?`).bind(ing.item_id,locationId,roundQty(ing.quantity*line.quantity),n(ing.last_unit_cost_cents),batchNo,line.sku));
        stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));
        stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      }
    }
    for (const [itemId, qty] of required) {
      const item = await one(db,'SELECT last_unit_cost_cents FROM items WHERE id=?',itemId);
      stmts.push(db.prepare(`UPDATE stock_balances SET quantity=quantity-?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND location_id=? AND quantity>=?`).bind(qty,itemId,locationId,qty));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));
      stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,reason,performed_by,idempotency_key) VALUES(?,?,'issue',?,?, 'sales_closeout',(SELECT id FROM daily_sales_batches WHERE batch_no=?),?,?,?)`).bind(itemId,locationId,-qty,n(item?.last_unit_cost_cents),batchNo,`æ¯æ—¥é”€å”®ç»“å• ${batchNo} é…æ–¹æ‰£æ–™`,actor,`SALES:${batchNo}:${itemId}:${locationId}`));
    }
    stmts.push(db.prepare(`UPDATE daily_sales_batches SET status='posted',posted_at=CURRENT_TIMESTAMP WHERE batch_no=? AND status='pending'`).bind(batchNo));
    stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));
    stmts.push(db.prepare(`DELETE FROM posting_assertions`));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,(SELECT id FROM daily_sales_batches WHERE batch_no=?),?)`).bind(actor,'import_daily_sales','daily_sales_batch',batchNo,JSON.stringify({source,sale_date:saleDate,products:prepared.length,rows:input.length,consumption:Object.fromEntries(required)})));
    try {
      await db.batch(stmts);
    } catch (e) {
      const duplicate = await one(db,`SELECT id,batch_no,status FROM daily_sales_batches WHERE source=? AND sale_date=? AND location_id=? AND status IN ('pending','posted') ORDER BY id DESC LIMIT 1`,source,saleDate,locationId);
      if (duplicate) return json({success:true,duplicate:true,batch_id:duplicate.id,batch_no:duplicate.batch_no,status:duplicate.status,message:'è¯¥æ¥æºã€è¥ä¸šæ—¥æœŸå’Œä»“åº“å·²æœ‰æ­£åœ¨å¤„ç†æˆ–å·²è¿‡è´¦ç»“å•ã€‚'},409);
      throw e;
    }
    const posted = await one(db,'SELECT id FROM daily_sales_batches WHERE batch_no=?',batchNo);
    const batchId = posted?.id;
    return json({success:true,batch_id:batchId,batch_no:batchNo,products:prepared.length,rows:input.length,consumed_items:required.size,total_quantity:prepared.reduce((a,x)=>a+x.quantity,0)},201);
  }
  const reverseMatch = path.match(/^\/sales\/batches\/(\d+)\/reverse$/);
  if (reverseMatch && method === 'POST') {
    const id = Number(reverseMatch[1]), idem=s(body.idempotency_key);
    if(!idem)return bad('é”€å”®ç»“å•å†²é”€å¿…é¡»æä¾›é˜²é‡å¤ç¼–å·ã€‚');
    const already=await one(db,`SELECT id,batch_no,status,reverse_idempotency_key FROM daily_sales_batches WHERE id=?`,id);
    if(already?.status==='reversed' && already.reverse_idempotency_key===idem)return json({success:true,duplicate:true,batch_no:already.batch_no});
    const batch = await one(db,`SELECT * FROM daily_sales_batches WHERE id=? AND status='posted'`,id);
    if (!batch) return bad('æ‰¾ä¸åˆ°å¯å†²é”€çš„å·²è¿‡è´¦é”€å”®ç»“å•ï¼Œæˆ–è¯¥ç»“å•å·²ç»å†²é”€ã€‚',404);
    const cons = await rows(db,`SELECT item_id,location_id,SUM(quantity) quantity,MAX(unit_cost_cents) unit_cost_cents FROM daily_sales_consumptions WHERE batch_id=? GROUP BY item_id,location_id`,id);
    const reason = s(body.reason);
    if (reason.length < 4) return bad('è¯·å¡«å†™è‡³å°‘ 4 ä¸ªå­—çš„å†²é”€åŽŸå› ã€‚');
    const stmts=[db.prepare(`UPDATE daily_sales_batches SET status='reversed',reverse_reason=?,reverse_idempotency_key=?,reversed_at=CURRENT_TIMESTAMP WHERE id=? AND status='posted'`).bind(reason,idem,id),db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`),db.prepare(`DELETE FROM posting_assertions`)];
    for (const x of cons) {
      stmts.push(db.prepare(`INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?) ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=stock_balances.quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP`).bind(x.item_id,x.location_id,x.quantity));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,reason,performed_by,idempotency_key) VALUES(?,?,'return',? ,?,'sales_closeout_reversal',?,?,?,?)`).bind(x.item_id,x.location_id,x.quantity,x.unit_cost_cents,id,reason,actor,`SALES-REV:${idem}:${x.item_id}:${x.location_id}`));
    }
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor,'reverse_daily_sales','daily_sales_batch',id,JSON.stringify({reason,restored_items:cons.length, idempotency_key:idem})));
    try { await db.batch(stmts); }
    catch(e) {
      const after=await one(db,'SELECT status,reverse_idempotency_key FROM daily_sales_batches WHERE id=?',id);
      if(after?.status==='reversed' && after.reverse_idempotency_key===idem)return json({success:true,duplicate:true,batch_no:batch.batch_no});
      throw e;
    }
    return json({success:true,restored_items:cons.length,batch_no:batch.batch_no});
  }

  if (path === '/transfers' && method === 'GET') {
    return json(await rows(db,`SELECT t.*,a.name from_location_name,b.name to_location_name,(SELECT COUNT(*) FROM stock_transfer_lines tl WHERE tl.transfer_id=t.id) line_count FROM stock_transfers t JOIN locations a ON a.id=t.from_location_id JOIN locations b ON b.id=t.to_location_id ORDER BY t.id DESC LIMIT 200`));
  }
  if (path === '/transfers' && method === 'POST') {
    const from=n(body.from_location_id),to=n(body.to_location_id),lines=Array.isArray(body.lines)?body.lines:[],idem=s(body.idempotency_key)||'';
    if(!idem)return bad('åº“å­˜è°ƒæ‹¨å¿…é¡»æä¾›é˜²é‡å¤ç¼–å·ã€‚');
    {const duplicate=await one(db,'SELECT id,transfer_no,status FROM stock_transfers WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,transfer_id:duplicate.id,transfer_no:duplicate.transfer_no,status:duplicate.status});}
    if(!from||!to||from===to||!lines.length)return bad('è¯·é€‰æ‹©ä¸åŒçš„è°ƒå‡ºä»“åº“ã€è°ƒå…¥ä»“åº“å’Œè°ƒæ‹¨è´§å“ã€‚');
    if(!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',from))||!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',to)))return bad('è°ƒå‡ºæˆ–è°ƒå…¥ä»“åº“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const clean=[],seen=new Set();
    for(const [i,line] of lines.entries()){
      const itemId=n(line.item_id),qty=roundQty(n(line.quantity,NaN));
      if(!itemId||!Number.isFinite(qty)||qty<=0||seen.has(itemId))return bad(`ç¬¬ ${i+1} é¡¹è°ƒæ‹¨è´§å“æ— æ•ˆæˆ–é‡å¤ã€‚`);seen.add(itemId);
      const item=await one(db,'SELECT last_unit_cost_cents FROM items WHERE id=? AND is_active=1',itemId);if(!item)return bad(`ç¬¬ ${i+1} é¡¹è´§å“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚`);
      const bal=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',itemId,from);if(n(bal?.quantity)+1e-9<qty)return bad(`è´§å“ ${itemId} åœ¨è°ƒå‡ºä»“åº“åº“å­˜ä¸è¶³ã€‚`,409);
      clean.push({itemId,qty,cost:n(item.last_unit_cost_cents)});
    }
    const transferNo=newNo('TRF'),stmts=[db.prepare(`INSERT INTO stock_transfers(transfer_no,idempotency_key,from_location_id,to_location_id,status,notes,created_by) VALUES(?,?,?,?,'posted',?,?)`).bind(transferNo,idem||null,from,to,s(body.notes)||null,actor)];
    for(const x of clean){
      stmts.push(db.prepare(`INSERT INTO stock_transfer_lines(transfer_id,item_id,quantity) SELECT id,?,? FROM stock_transfers WHERE transfer_no=?`).bind(x.itemId,x.qty,transferNo));
      stmts.push(db.prepare(`UPDATE stock_balances SET quantity=quantity-?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND location_id=? AND quantity>=?`).bind(x.qty,x.itemId,from,x.qty));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,reason,performed_by,idempotency_key) VALUES(?,?,'transfer_out',?,?, 'stock_transfer',(SELECT id FROM stock_transfers WHERE transfer_no=?),?,?,?)`).bind(x.itemId,from,-x.qty,x.cost,transferNo,`è°ƒæ‹¨ ${transferNo} â†’ ${to}`,actor,`TRANSFER:${idem}:${x.itemId}:OUT`));
      stmts.push(db.prepare(`INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?) ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=stock_balances.quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP`).bind(x.itemId,to,x.qty));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,reason,performed_by,idempotency_key) VALUES(?,?,'transfer_in',?,?, 'stock_transfer',(SELECT id FROM stock_transfers WHERE transfer_no=?),?,?,?)`).bind(x.itemId,to,x.qty,x.cost,transferNo,`è°ƒæ‹¨ ${transferNo} â† ${from}`,actor,`TRANSFER:${idem}:${x.itemId}:IN`));
    }
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor,'post_transfer','stock_transfer',JSON.stringify({transfer_no:transferNo,from,to,lines:clean})));
    try { const result=await db.batch(stmts);return json({success:true,transfer_id:result[0]?.meta?.last_row_id,transfer_no:transferNo},201); } catch(e) { const duplicate=await one(db,'SELECT id,transfer_no,status FROM stock_transfers WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,transfer_id:duplicate.id,transfer_no:duplicate.transfer_no,status:duplicate.status});throw e; }
  }

  if (path === '/receipts' && method === 'GET') {
    const sql=auth.role==='staff'?`SELECT r.id,r.receipt_no,r.purchase_order_id,r.location_id,r.delivery_note_no,r.receipt_date,r.status,r.received_by,NULL total_cents,r.notes,r.created_at,r.posted_at,p.po_number,s.name supplier_name,l.name location_name FROM purchase_receipts r JOIN purchase_orders p ON p.id=r.purchase_order_id JOIN suppliers s ON s.id=p.supplier_id JOIN locations l ON l.id=r.location_id ORDER BY r.id DESC LIMIT 200`:`SELECT r.*,p.po_number,s.name supplier_name,l.name location_name FROM purchase_receipts r JOIN purchase_orders p ON p.id=r.purchase_order_id JOIN suppliers s ON s.id=p.supplier_id JOIN locations l ON l.id=r.location_id ORDER BY r.id DESC LIMIT 200`;
    return json(await rows(db,sql));
  }
  if (path === '/receipts' && method === 'POST') {
    const poId=n(body.purchase_order_id), locationId=n(body.location_id), lines=Array.isArray(body.lines)?body.lines:[];
    const po=await one(db,`SELECT p.*,s.id supplier_id,s.payment_terms FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id WHERE p.id=?`,poId);
    if(!po || !locationId || !lines.length || lines.length>500) return bad('è¯·é€‰æ‹©æœ‰æ•ˆé‡‡è´­å•ã€æ”¶è´§ä»“åº“å¹¶å¡«å†™ 1â€“500 è¡Œæ”¶è´§æ˜Žç»†ã€‚');
    if(!['draft','ordered','part_received','approved'].includes(po.status)) return bad('è¯¥é‡‡è´­å•å½“å‰çŠ¶æ€ä¸å…è®¸æ”¶è´§ã€‚',409);
    if(!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',locationId))) return bad('æ”¶è´§ä»“åº“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const receiptNo=s(body.receipt_no)||newNo('GRN');
    const idem=s(body.idempotency_key)||`${poId}:${receiptNo}`;
    const dup=await one(db,'SELECT id,receipt_no,status FROM purchase_receipts WHERE idempotency_key=? OR receipt_no=?',idem,receiptNo);
    if(dup) return json({success:true,duplicate:true,receipt_id:dup.id,receipt_no:dup.receipt_no,status:dup.status});
    const clean=[]; let total=0; const seen=new Set();
    for(const [i,line] of lines.entries()){
      const lineId=n(line.purchase_order_item_id);
      const poLine=await one(db,'SELECT li.*,i.last_unit_cost_cents FROM purchase_order_items li JOIN items i ON i.id=li.item_id WHERE li.id=? AND li.purchase_order_id=?',lineId,poId);
      const purchaseQty=roundQty(n(line.purchase_quantity ?? line.quantity,NaN));
      const factor=n(poLine?.conversion_factor,1);
      const qty=roundQty(purchaseQty*factor);
      if(!poLine||seen.has(lineId)||!Number.isFinite(purchaseQty)||purchaseQty<=0||!Number.isFinite(factor)||factor<=0||qty>poLine.ordered_qty-poLine.received_qty+1e-9||purchaseQty>n(poLine.ordered_purchase_qty)-n(poLine.received_purchase_qty)+1e-9)return bad(`ç¬¬ ${i+1} è¡Œæ”¶è´§æ•°é‡æ— æ•ˆã€é‡å¤æˆ–è¶…è¿‡æœªæ”¶æ•°é‡ã€‚`);
      seen.add(lineId);
      const storedPurchaseUnitCost=Math.round(n(poLine.purchase_unit_cost_cents||poLine.unit_cost_cents*factor));
      const unitCost=auth?.role==='staff'?storedPurchaseUnitCost:Math.round(n(line.purchase_unit_cost_cents,storedPurchaseUnitCost));
      if(!Number.isSafeInteger(unitCost)||unitCost<0)return bad(`ç¬¬ ${i+1} è¡Œé‡‡è´­å•ä»·æ— æ•ˆã€‚`);
      const baseUnitCost=Math.round(unitCost/factor);
      clean.push({poLine,qty,purchaseQty,unitCost,baseUnitCost,batch_code:s(line.batch_code)||null,expiry_date:s(line.expiry_date)||null});
      total+=Math.round(purchaseQty*unitCost);
    }
    const receiptDate=s(body.receipt_date)||todayKL();
    if(!isDate(receiptDate))return bad('æ”¶è´§æ—¥æœŸæ ¼å¼å¿…é¡»æ˜¯ YYYY-MM-DDã€‚');
    const termsMatch=String(po.payment_terms||'').match(/(\d+)\s*(?:days?|å¤©)/i);
    const derivedDue=termsMatch?new Date(Date.parse(receiptDate+'T00:00:00Z')+Number(termsMatch[1])*86400000).toISOString().slice(0,10):receiptDate;
    const dueDate=s(body.due_date)||derivedDue;
    if(!isDate(dueDate))return bad('åº”ä»˜åˆ°æœŸæ—¥æ ¼å¼å¿…é¡»æ˜¯ YYYY-MM-DDã€‚');
    const idExpr='(SELECT id FROM purchase_receipts WHERE receipt_no=?)';
    const stmts=[db.prepare(`INSERT INTO purchase_receipts(receipt_no,idempotency_key,purchase_order_id,location_id,delivery_note_no,receipt_date,status,received_by,total_cents,notes) VALUES(?,?,?,?,?,?,'pending',?,?,?)`).bind(receiptNo,idem,poId,locationId,s(body.delivery_note_no)||null,receiptDate,auth.id,total,s(body.notes)||null)];
    for(const x of clean){
      stmts.push(db.prepare(`INSERT INTO purchase_receipt_lines(receipt_id,purchase_order_item_id,item_id,received_qty,unit_cost_cents,batch_code,expiry_date,received_purchase_qty,purchase_unit,conversion_factor) VALUES(${idExpr},?,?,?,?,?,?,?,?,?)`).bind(receiptNo,x.poLine.id,x.poLine.item_id,x.qty,x.baseUnitCost,x.batch_code,x.expiry_date,x.purchaseQty,x.poLine.purchase_unit,x.poLine.conversion_factor));
      stmts.push(db.prepare(`UPDATE purchase_order_items SET received_qty=received_qty+?,received_purchase_qty=received_purchase_qty+? WHERE id=? AND received_qty+?<=ordered_qty+0.0000001 AND received_purchase_qty+?<=ordered_purchase_qty+0.0000001`).bind(x.qty,x.purchaseQty,x.poLine.id,x.qty,x.purchaseQty));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));
      stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      stmts.push(db.prepare(`INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?) ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=stock_balances.quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP`).bind(x.poLine.item_id,locationId,x.qty));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,batch_code,expiry_date,reason,performed_by) VALUES(?,?,'purchase_receive',?,?,'purchase_receipt',${idExpr},?,?,?,?)`).bind(x.poLine.item_id,locationId,x.qty,x.baseUnitCost,receiptNo,x.batch_code,x.expiry_date,`æ”¶è´§å• ${receiptNo}`,actor));
      stmts.push(db.prepare(`UPDATE items SET last_unit_cost_cents=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(x.baseUnitCost,x.poLine.item_id));
      stmts.push(db.prepare(`INSERT INTO item_cost_history(item_id,supplier_id,purchase_order_id,receipt_id,unit_cost_cents) VALUES(?,?,?,${idExpr},?)`).bind(x.poLine.item_id,po.supplier_id,poId,receiptNo,x.baseUnitCost));
    }
    if(total>0) stmts.push(db.prepare(`INSERT INTO ap_entries(supplier_id,entry_type,entry_no,entry_date,due_date,amount_cents,source_type,source_id,notes,created_by) VALUES(?,'invoice',?,?,?,?, 'purchase_receipt',${idExpr},?,?)`).bind(po.supplier_id,`AP-${receiptNo}`,receiptDate,dueDate,total,receiptNo,`é‡‡è´­æ”¶è´§ ${receiptNo} / ${po.po_number}`,auth.id));
    stmts.push(db.prepare(`UPDATE purchase_orders SET status=CASE WHEN NOT EXISTS(SELECT 1 FROM purchase_order_items WHERE purchase_order_id=? AND ordered_qty>received_qty+0.0000001) THEN 'received' ELSE 'part_received' END,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(poId,poId));
    stmts.push(db.prepare(`UPDATE purchase_receipts SET status='posted',posted_at=CURRENT_TIMESTAMP WHERE receipt_no=? AND status='pending'`).bind(receiptNo));
    stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));
    stmts.push(db.prepare(`DELETE FROM posting_assertions`));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,${idExpr},?)`).bind(actor,'post_receipt','purchase_receipt',receiptNo,JSON.stringify({receipt_no:receiptNo,po_id:poId,total_cents:total,line_count:clean.length})));
    try {
      const result=await db.batch(stmts);
      return json({success:true,receipt_id:result[0]?.meta?.last_row_id,receipt_no:receiptNo,total_cents:total},201);
    } catch(e) {
      const existing=await one(db,'SELECT id,receipt_no,status FROM purchase_receipts WHERE idempotency_key=? OR receipt_no=?',idem,receiptNo);
      if(existing)return json({success:true,duplicate:true,receipt_id:existing.id,receipt_no:existing.receipt_no,status:existing.status});
      throw e;
    }
  }

  const receiptLinesMatch=path.match(/^\/purchase-orders\/(\d+)\/receipt-lines$/);
  if(receiptLinesMatch && method==='GET'){
    const poId=Number(receiptLinesMatch[1]);
    return json(await rows(db,`SELECT rl.id purchase_receipt_line_id,rl.purchase_order_item_id,rl.item_id,i.sku,i.name item_name,i.base_unit,rl.received_qty,rl.unit_cost_cents,rl.batch_code,rl.expiry_date,rl.purchase_unit,rl.conversion_factor,rl.received_purchase_qty,r.receipt_no,r.receipt_date,r.location_id,l.name location_name,COALESCE((SELECT SUM(srl.quantity) FROM supplier_return_lines srl JOIN supplier_returns sr ON sr.id=srl.return_id WHERE srl.purchase_receipt_line_id=rl.id AND sr.status='posted'),0) returned_qty FROM purchase_receipt_lines rl JOIN purchase_receipts r ON r.id=rl.receipt_id JOIN purchase_order_items poi ON poi.id=rl.purchase_order_item_id JOIN items i ON i.id=rl.item_id JOIN locations l ON l.id=r.location_id WHERE poi.purchase_order_id=? AND r.status='posted' ORDER BY r.receipt_date,r.id,i.name`,poId));
  }

  if (path === '/supplier-returns' && method === 'GET') {
    return json(await rows(db,`SELECT r.*,s.name supplier_name,p.po_number,l.name location_name FROM supplier_returns r JOIN suppliers s ON s.id=r.supplier_id JOIN purchase_orders p ON p.id=r.purchase_order_id JOIN locations l ON l.id=r.location_id ORDER BY r.id DESC LIMIT 200`));
  }
  if (path === '/supplier-returns' && method === 'POST') {
    const poId=n(body.purchase_order_id), locationId=n(body.location_id), lines=Array.isArray(body.lines)?body.lines:[], reason=s(body.reason);
    const idem=s(body.idempotency_key)||'';
    if(!idem)return bad('é‡‡è´­é€€è´§ç¼ºå°‘é˜²é‡å¤æäº¤ç¼–å·ï¼Œè¯·åˆ·æ–°åŽé‡è¯•ã€‚');
    const duplicate=await one(db,'SELECT id,return_no,status,total_cents FROM supplier_returns WHERE idempotency_key=?',idem);
    if(duplicate)return json({success:true,duplicate:true,return_id:duplicate.id,return_no:duplicate.return_no,status:duplicate.status,total_cents:duplicate.total_cents});
    const po=await one(db,'SELECT * FROM purchase_orders WHERE id=?',poId);
    if(!po||!locationId||!lines.length||lines.length>500||reason.length<3)return bad('é‡‡è´­å•ã€é€€å›žä»“åº“ã€1â€“500 è¡Œæ”¶è´§æ˜Žç»†å’Œé€€è´§åŽŸå› å¿…å¡«ã€‚');
    if(!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',locationId)))return bad('é€€å›žä»“åº“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const clean=[];let total=0;const seen=new Set();
    for(const [i,line] of lines.entries()){
      const receiptLineId=n(line.purchase_receipt_line_id),qty=roundQty(n(line.quantity,NaN));
      const receiptLine=await one(db,`SELECT rl.*,r.purchase_order_id,r.location_id,r.status receipt_status FROM purchase_receipt_lines rl JOIN purchase_receipts r ON r.id=rl.receipt_id WHERE rl.id=?`,receiptLineId);
      if(!receiptLine||receiptLine.purchase_order_id!==poId||receiptLine.receipt_status!=='posted'||receiptLine.location_id!==locationId||seen.has(receiptLineId)||!Number.isFinite(qty)||qty<=0)return bad(`ç¬¬ ${i+1} è¡Œé€€è´§å¿…é¡»é€‰æ‹©æœ¬ä»“åº“å†…åŽŸæ”¶è´§å•çš„æœ‰æ•ˆæ˜Žç»†ï¼Œä¸”æ•°é‡å¿…é¡»å¤§äºŽé›¶ã€‚`);
      seen.add(receiptLineId);
      const returned=await one(db,`SELECT COALESCE(SUM(srl.quantity),0) qty FROM supplier_return_lines srl JOIN supplier_returns sr ON sr.id=srl.return_id WHERE srl.purchase_receipt_line_id=? AND sr.status='posted'`,receiptLineId);
      if(n(returned.qty)+qty>receiptLine.received_qty+1e-9)return bad(`åŽŸæ”¶è´§å• ${receiptLineId} çš„é€€è´§æ•°é‡è¶…è¿‡å®žé™…æ”¶è´§æ•°é‡ã€‚`);
      const bal=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',receiptLine.item_id,locationId);
      if(n(bal?.quantity)+1e-9<qty)return bad(`åº“å­˜ä¸è¶³ï¼Œä¸èƒ½é€€å›žè´§å“ ${receiptLine.item_id}ã€‚`,409);
      clean.push({receiptLine,qty});total+=Math.round(qty*receiptLine.unit_cost_cents);
    }
    const retNo=newNo('RTN'),returnDate=s(body.return_date)||todayKL();
    if(!isDate(returnDate))return bad('é€€è´§æ—¥æœŸæ ¼å¼å¿…é¡»æ˜¯ YYYY-MM-DDã€‚');
    const retExpr='(SELECT id FROM supplier_returns WHERE return_no=?)';
    const stmts=[db.prepare(`INSERT INTO supplier_returns(return_no,idempotency_key,purchase_order_id,supplier_id,location_id,status,reason,created_by,total_cents,return_date) VALUES(?,?,?,?,?,'draft',?,?,?,?)`).bind(retNo,idem,poId,po.supplier_id,locationId,reason,auth.id,total,returnDate)];
    for(const x of clean){
      const r=x.receiptLine;
      stmts.push(db.prepare(`INSERT INTO supplier_return_lines(return_id,purchase_order_item_id,purchase_receipt_line_id,item_id,quantity,unit_cost_cents) VALUES(${retExpr},?,?,?,?,?)`).bind(retNo,r.purchase_order_item_id,r.id,r.item_id,x.qty,r.unit_cost_cents));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) SELECT CASE WHEN COALESCE((SELECT SUM(srl.quantity) FROM supplier_return_lines srl JOIN supplier_returns sr ON sr.id=srl.return_id WHERE srl.purchase_receipt_line_id=? AND sr.status IN ('draft','posted')),0)<=?+0.000001 THEN 1 ELSE 0 END`).bind(r.id,r.received_qty));
      stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      stmts.push(db.prepare(`UPDATE stock_balances SET quantity=quantity-?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND location_id=? AND quantity>=?`).bind(x.qty,r.item_id,locationId,x.qty));
      stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));stmts.push(db.prepare(`DELETE FROM posting_assertions`));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,reason,performed_by) VALUES(?,?,'issue',?,?,'supplier_return',${retExpr},?,?)`).bind(r.item_id,locationId,-x.qty,r.unit_cost_cents,retNo,`é€€å›žä¾›åº”å•† ${retNo}ï¼š${reason}`,actor));
    }
    if(total>0)stmts.push(db.prepare(`INSERT INTO ap_entries(supplier_id,entry_type,entry_no,entry_date,amount_cents,source_type,source_id,notes,created_by) VALUES(?,'credit_note',?,?,?,'supplier_return',${retExpr},?,?)`).bind(po.supplier_id,`CN-${retNo}`,returnDate,total,retNo,`é‡‡è´­é€€è´§ ${retNo}`,auth.id));
    stmts.push(db.prepare(`UPDATE supplier_returns SET status='posted',posted_at=CURRENT_TIMESTAMP WHERE return_no=? AND status='draft'`).bind(retNo));
    stmts.push(db.prepare(`INSERT INTO posting_assertions(ok) VALUES(changes())`));stmts.push(db.prepare(`DELETE FROM posting_assertions`));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,${retExpr},?)`).bind(actor,'post_supplier_return','supplier_return',retNo,JSON.stringify({return_no:retNo,total_cents:total,reason,receipt_lines:clean.map(x=>x.receiptLine.id)})));
    try{const result=await db.batch(stmts);return json({success:true,return_id:result[0]?.meta?.last_row_id,return_no:retNo,total_cents:total},201);}
    catch(e){const after=await one(db,'SELECT id,return_no,status,total_cents FROM supplier_returns WHERE idempotency_key=?',idem);if(after)return json({success:true,duplicate:true,return_id:after.id,return_no:after.return_no,status:after.status,total_cents:after.total_cents});throw e;}
  }

  if (path === '/ap/summary' && method === 'GET') {
    return json(await rows(db,`SELECT s.id supplier_id,s.name supplier_name,
      COALESCE(SUM(CASE WHEN e.entry_type IN ('invoice','debit_note') THEN e.amount_cents WHEN e.entry_type IN ('payment','credit_note') THEN -e.amount_cents ELSE 0 END),0) balance_cents,
      MAX(0,COALESCE(SUM(CASE WHEN e.entry_type='invoice' AND e.due_date IS NOT NULL AND date(e.due_date)<date('now','+8 hours') THEN e.amount_cents-COALESCE(a.allocated,0) ELSE 0 END),0)-COALESCE(SUM(CASE WHEN e.entry_type='credit_note' THEN e.amount_cents ELSE 0 END),0)) overdue_cents
      FROM suppliers s LEFT JOIN ap_entries e ON e.supplier_id=s.id
      LEFT JOIN (SELECT invoice_entry_id,SUM(amount_cents) allocated FROM ap_allocations GROUP BY invoice_entry_id) a ON a.invoice_entry_id=e.id
      WHERE s.is_active=1 GROUP BY s.id ORDER BY s.name`));
  }
  if (path === '/ap/entries' && method === 'GET') {
    return json(await rows(db,`SELECT e.*,s.name supplier_name,COALESCE(a.allocated,0) allocated_cents,
      CASE WHEN e.entry_type='invoice' THEN e.amount_cents-COALESCE(a.allocated,0) WHEN e.entry_type='credit_note' THEN -e.amount_cents WHEN e.entry_type='debit_note' THEN e.amount_cents ELSE 0 END outstanding_cents
      FROM ap_entries e JOIN suppliers s ON s.id=e.supplier_id
      LEFT JOIN (SELECT invoice_entry_id,SUM(amount_cents) allocated FROM ap_allocations GROUP BY invoice_entry_id) a ON a.invoice_entry_id=e.id
      ORDER BY e.entry_date DESC,e.id DESC LIMIT 500`));
  }
  if (path === '/ap/payments' && method === 'POST') {
    const supplierId=n(body.supplier_id), amount=Math.round(n(body.amount_cents)), accountId=n(body.account_id)||null;
    const idem=s(body.idempotency_key)||'';
    if(!idem)return bad('ä»˜æ¬¾å¿…é¡»æä¾›å¹‚ç­‰é”®ï¼Œè¯·å‹¿é‡å¤æäº¤ã€‚');
    {const duplicate=await one(db,'SELECT id,entry_no,amount_cents FROM ap_entries WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,payment_no:duplicate.entry_no,amount_cents:duplicate.amount_cents});}
    if(!supplierId||!Number.isSafeInteger(amount)||amount<=0||!accountId)return bad('è¯·é€‰æ‹©ä¾›åº”å•†ã€ä»˜æ¬¾è´¦æˆ·å¹¶å¡«å†™æœ‰æ•ˆä»˜æ¬¾é‡‘é¢ã€‚');
    if(!(await one(db,'SELECT id FROM suppliers WHERE id=? AND is_active=1',supplierId)))return bad('ä¾›åº”å•†ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const invoices=await rows(db,`SELECT e.id,e.amount_cents,COALESCE(a.allocated,0) allocated FROM ap_entries e LEFT JOIN (SELECT invoice_entry_id,SUM(amount_cents) allocated FROM ap_allocations GROUP BY invoice_entry_id) a ON a.invoice_entry_id=e.id WHERE e.supplier_id=? AND e.entry_type='invoice' AND e.amount_cents>COALESCE(a.allocated,0) ORDER BY e.entry_date,e.id`,supplierId);
    const invoiceOpen=invoices.reduce((sum,x)=>sum+x.amount_cents-x.allocated,0);
    const credits=await one(db,`SELECT COALESCE(SUM(amount_cents),0) cents FROM ap_entries WHERE supplier_id=? AND entry_type='credit_note'`,supplierId);
    const available=Math.max(0,invoiceOpen-n(credits?.cents));
    if(amount>available)return bad(`ä»˜æ¬¾é‡‘é¢è¶…è¿‡æ‰£é™¤ä¾›åº”å•†è´·é¡¹åŽçš„æœªä»˜ä½™é¢ RM ${(available/100).toFixed(2)}ã€‚å¦‚å±žé¢„ä»˜æ¬¾ï¼Œè¯·å¦è¡Œç™»è®°ä¾›åº”å•†é¢„ä»˜æ¬¾ã€‚`);
    if(!(await one(db,'SELECT id FROM finance_accounts WHERE id=? AND is_active=1',accountId)))return bad('ä»˜æ¬¾è´¦æˆ·ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const paymentNo=s(body.payment_no)||newNo('PAY');
    let remain=amount;const alloc=[];
    for(const inv of invoices){if(remain<=0)break;const part=Math.min(remain,inv.amount_cents-inv.allocated);if(part>0){alloc.push({invoice_id:inv.id,amount:part});remain-=part;}}
    const stmts=[db.prepare(`INSERT INTO ap_entries(supplier_id,entry_type,entry_no,entry_date,amount_cents,notes,created_by,idempotency_key) VALUES(?,'payment',?,?,?, ?,?,?)`).bind(supplierId,paymentNo,s(body.payment_date)||todayKL(),amount,s(body.notes)||null,auth.id,idem||null)];
    for(const a of alloc)stmts.push(db.prepare(`INSERT INTO ap_allocations(payment_entry_id,invoice_entry_id,amount_cents) SELECT p.id,?,? FROM ap_entries p WHERE p.entry_no=? AND p.entry_type='payment'`).bind(a.invoice_id,a.amount,paymentNo));
    stmts.push(db.prepare(`INSERT INTO finance_transactions(account_id,transaction_date,direction,amount_cents,category,description,reference_no,idempotency_key) VALUES(?,?,'out',?,'ä¾›åº”å•†ä»˜æ¬¾',?,?,?)`).bind(accountId,s(body.payment_date)||todayKL(),amount,`ä¾›åº”å•†ä»˜æ¬¾ ${paymentNo}`,paymentNo,`AP:${idem}`));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor,'supplier_payment','ap_payment',JSON.stringify({payment_no:paymentNo,supplier_id:supplierId,amount_cents:amount,allocations:alloc})));
    try { await db.batch(stmts); } catch(e) { {const duplicate=await one(db,'SELECT id,entry_no,amount_cents FROM ap_entries WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,payment_no:duplicate.entry_no,amount_cents:duplicate.amount_cents});} throw e; }
    return json({success:true,payment_no:paymentNo,amount_cents:amount,allocated_cents:alloc.reduce((a,x)=>a+x.amount,0)},201);
  }
  return null;
}
