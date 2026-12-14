import { handleProductionRoute } from './production.js';
const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers });
const fail = (message, status = 400) => json({ error: message }, status);
const n = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;
const roundStock = q => Math.round((Number(q) + Number.EPSILON) * 1e6) / 1e6;
const s = (v) => String(v ?? '').trim();
const todayKL = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kuala_Lumpur',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const actor = (b) => s(b?.__auth?.display_name || b?.__auth?.username || 'system');
const audit = (db, who, action, type, id, details = {}) => db.prepare(
  'INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)'
).bind(who, action, type, id ?? null, JSON.stringify(details));
const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const one = (db, sql, ...args) => db.prepare(sql).bind(...args).first();

async function dashboard(db) {
  const [items, low, pending, value, poToday, waste, expenses, sales] = await Promise.all([
    one(db, 'SELECT COUNT(*) n FROM items WHERE is_active=1'),
    one(db, `SELECT COUNT(*) n FROM items i LEFT JOIN (SELECT item_id,SUM(quantity) qty FROM stock_balances GROUP BY item_id) b ON b.item_id=i.id WHERE i.is_active=1 AND COALESCE(b.qty,0)<=i.min_stock`),
    one(db, "SELECT COUNT(*) n FROM purchase_orders WHERE status IN ('draft','approved','ordered','part_received')"),
    one(db, 'SELECT COALESCE(SUM(b.quantity*i.last_unit_cost_cents),0) cents FROM stock_balances b JOIN items i ON i.id=b.item_id'),
    one(db, "SELECT COALESCE(SUM(subtotal_cents),0) cents FROM purchase_orders WHERE order_date=date('now','+8 hours') AND status<>'cancelled'"),
    one(db, "SELECT COUNT(*) n FROM stock_movements WHERE movement_type='waste' AND date(created_at,'+8 hours')=date('now','+8 hours')"),
    one(db, "SELECT COALESCE(SUM(amount_cents),0) cents FROM expenses WHERE expense_date=date('now','+8 hours')"),
    one(db, `SELECT COUNT(*) n FROM daily_sales_batches WHERE status='posted' AND sale_date>=date('now','+8 hours','start of month')`)
  ]);
  return { item_count: items.n, low_stock_count: low.n, pending_po_count: pending.n, stock_value_cents: value.cents, purchase_today_cents: poToday.cents, waste_today_count: waste.n, expenses_today_cents: expenses.cents, sales_batch_count: sales.n };
}

async function movement(db, b) {
  const allowed = ['waste'];
  const idem=s(b.idempotency_key);
  if(!idem) throw new Error('ç¼ºå°‘é˜²é‡å¤æäº¤ç¼–å·ï¼Œè¯·åˆ·æ–°åŽé‡è¯•ã€‚');
  const duplicate=await one(db,'SELECT id FROM stock_movements WHERE idempotency_key=?',idem);
  if(duplicate) return { id:duplicate.id, duplicate:true };
  const itemId = n(b.item_id), locId = n(b.location_id), qty = n(b.quantity);
  if (!itemId || !locId || !allowed.includes(b.movement_type) || qty <= 0 || !Number.isFinite(qty)) throw new Error('æŸè€—è®°å½•éœ€è¦é€‰æ‹©è´§å“ã€ä»“åº“å’Œå¤§äºŽé›¶çš„æŸè€—æ•°é‡ã€‚');
  const signed = ['issue','waste','transfer_out'].includes(b.movement_type) ? -Math.abs(qty) : (b.movement_type === 'adjustment' ? qty : Math.abs(qty));
  const item = await one(db,'SELECT id FROM items WHERE id=? AND is_active=1',itemId);
  if (!item) throw new Error('è´§å“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
  const location = await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',locId);
  if (!location) throw new Error('ä»“åº“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
  const stmts = [
    db.prepare('INSERT OR IGNORE INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,0)').bind(itemId,locId),
    db.prepare('UPDATE stock_balances SET quantity=quantity+?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND location_id=? AND quantity+?>=-0.0000001').bind(signed,itemId,locId,signed),
    db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'),
    db.prepare('DELETE FROM posting_assertions'),
    db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,reference_type,reference_id,batch_code,expiry_date,reason,performed_by,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).bind(itemId,locId,b.movement_type,signed,n(b.unit_cost_cents),b.reference_type||null,b.reference_id||null,s(b.batch_code)||null,s(b.expiry_date)||null,s(b.reason)||null,actor(b),idem),
    db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'stock_movement','item',itemId,JSON.stringify({...b,signed_quantity:signed}))
  ];
  try {
    const result = await db.batch(stmts);
    return { id: result[4]?.meta?.last_row_id, signed_quantity: signed };
  } catch (e) {
    const raced=await one(db,'SELECT id FROM stock_movements WHERE idempotency_key=?',idem);
    if(raced)return {id:raced.id,duplicate:true};
    throw e;
  }
}

const toHex = bytes => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2,'0')).join('');
const fromHex = hex => new Uint8Array(String(hex).match(/.{1,2}/g)?.map(x=>parseInt(x,16)) || []);
async function sha256(value) { return toHex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))); }
async function passwordHash(password,saltHex) {
  const material = await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']);
  const salt = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const bits = await crypto.subtle.deriveBits({name:'PBKDF2',salt,iterations:210000,hash:'SHA-256'},material,256);
  return {salt:toHex(salt),hash:toHex(bits)};
}
function safeEqual(a,b) { const x=new TextEncoder().encode(String(a)), y=new TextEncoder().encode(String(b)); if(x.length!==y.length)return false; let v=0; for(let i=0;i<x.length;i++)v|=x[i]^y[i]; return v===0; }
function cookieValue(request,name) { const cookie=request.headers.get('Cookie')||''; for(const part of cookie.split(';')){const [k,...v]=part.trim().split('=');if(k===name)return v.join('=');} return ''; }
async function currentUser(request,db) {
  const token=cookieValue(request,'erp_session'); if(!token)return null;
  const tokenHash=await sha256(token);
  return await one(db,`SELECT u.id,u.username,u.display_name,u.role,u.must_change_password FROM app_sessions se JOIN app_users u ON u.id=se.user_id WHERE se.token_hash=? AND se.expires_at>datetime('now') AND u.is_active=1`,tokenHash);
}
function sessionCookie(request,token,maxAge=43200) {
  const secure=new URL(request.url).protocol==='https:'?' Secure':'';
  return `erp_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}
async function authLogin(request,db,body) {
  const username=s(body.username),password=String(body.password||'');
  if(!username||!password)return fail('è¯·è¾“å…¥è´¦å·å’Œå¯†ç ã€‚',400);
  const ipHash=await sha256(request.headers.get('CF-Connecting-IP')||'unknown-client');
  await db.prepare(`DELETE FROM auth_login_attempts WHERE created_at<datetime('now','-30 days')`).run();
  const attempts=await one(db,`SELECT COUNT(*) n FROM auth_login_attempts WHERE username=? COLLATE NOCASE AND ip_hash=? AND succeeded=0 AND created_at>=datetime('now','-15 minutes')`,username,ipHash);
  if(n(attempts?.n)>=10)return fail('ç™»å½•å°è¯•æ¬¡æ•°è¿‡å¤šï¼Œè¯· 15 åˆ†é’ŸåŽå†è¯•ã€‚',429);
  const user=await one(db,'SELECT * FROM app_users WHERE username=? COLLATE NOCASE AND is_active=1',username);
  if(!user){await db.prepare('INSERT INTO auth_login_attempts(username,ip_hash,succeeded) VALUES(?,?,0)').bind(username,ipHash).run();return fail('è´¦å·æˆ–å¯†ç é”™è¯¯ã€‚',401);}
  const computed=await passwordHash(password,user.password_salt);
  if(!safeEqual(computed.hash,user.password_hash)){await db.prepare('INSERT INTO auth_login_attempts(username,ip_hash,succeeded) VALUES(?,?,0)').bind(username,ipHash).run();return fail('è´¦å·æˆ–å¯†ç é”™è¯¯ã€‚',401);}
  await db.prepare('INSERT INTO auth_login_attempts(username,ip_hash,succeeded) VALUES(?,?,1)').bind(username,ipHash).run();
  const token=toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash=await sha256(token);
  await db.prepare(`DELETE FROM app_sessions WHERE expires_at<=datetime('now') OR user_id=?`).bind(user.id).run();
  await db.prepare(`INSERT INTO app_sessions(user_id,token_hash,expires_at) VALUES(?,?,datetime('now','+12 hours'))`).bind(user.id,tokenHash).run();
  const response=json({success:true,user:{id:user.id,username:user.username,display_name:user.display_name,role:user.role,must_change_password:!!user.must_change_password}});
  const h=new Headers(response.headers); h.append('Set-Cookie',sessionCookie(request,token));
  return new Response(response.body,{status:200,headers:h});
}
async function authBootstrap(request,db,env,body) {
  const expected=String(env.BOOTSTRAP_ADMIN_PASSWORD||'');
  if(expected.length<20)return fail('å°šæœªè®¾ç½® BOOTSTRAP_ADMIN_PASSWORD Worker Secretã€‚è¯·å…ˆè®¾ç½®è‡³å°‘ 20 ä½çš„ä¸€æ¬¡æ€§åˆå§‹åŒ–å¯†é’¥ã€‚',503);
  const count=await one(db,'SELECT COUNT(*) n FROM app_users');
  if(n(count?.n)>0)return fail('ç³»ç»Ÿç®¡ç†å‘˜å·²ç»åˆå§‹åŒ–ï¼Œä¸èƒ½å†æ¬¡æ‰§è¡Œé¦–æ¬¡åˆå§‹åŒ–ã€‚',409);
  if(!safeEqual(String(body.bootstrap_secret||''),expected))return fail('åˆå§‹åŒ–å¯†é’¥ä¸æ­£ç¡®ã€‚',403);
  const username=s(body.username),display=s(body.display_name)||username,password=String(body.password||'');
  if(!/^[A-Za-z0-9._-]{3,40}$/.test(username)||password.length<12)return fail('è´¦å·é¡»ä¸º 3â€“40 ä½è‹±æ–‡ã€æ•°å­—æˆ– ._-ï¼›å¯†ç è‡³å°‘ 12 ä½ã€‚');
  const h=await passwordHash(password);
  try {
    await db.batch([
      db.prepare('INSERT INTO app_bootstrap_lock(id,initialized_by) VALUES(1,?)').bind(display),
      db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'),
      db.prepare('DELETE FROM posting_assertions'),
      db.prepare(`INSERT INTO app_users(username,display_name,password_salt,password_hash,role,must_change_password) VALUES(?,?,?,?, 'owner',1)`).bind(username,display,h.salt,h.hash),
      db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) SELECT ?,'bootstrap_owner','app_user',id,? FROM app_users WHERE username=? COLLATE NOCASE`).bind(display,JSON.stringify({username}),username)
    ]);
  } catch(e) {
    const current=await one(db,'SELECT COUNT(*) n FROM app_users');
    const lock=await one(db,'SELECT id FROM app_bootstrap_lock WHERE id=1');
    if(n(current?.n)>0||lock)return fail('ç³»ç»Ÿç®¡ç†å‘˜å·²ç»åˆå§‹åŒ–ï¼Œä¸èƒ½å†æ¬¡æ‰§è¡Œé¦–æ¬¡åˆå§‹åŒ–ã€‚',409);
    throw e;
  }
  return authLogin(request,db,{username,password});
}

async function api(request, env) {
  const db = env.DB, url = new URL(request.url), method = request.method;
  const path = url.pathname.replace(/^\/api/, '').replace(/\/$/, '') || '/';
  if (['POST','PUT','PATCH','DELETE'].includes(method)) {
    const origin = request.headers.get('Origin');
    if (!origin) return fail('ç¼ºå°‘è¯·æ±‚æ¥æºä¿¡æ¯ï¼Œè¯·ä»Žç³»ç»Ÿç½‘é¡µé‡æ–°æäº¤ã€‚',403);
    try { if (new URL(origin).origin !== url.origin) return fail('è·¨ç«™è¯·æ±‚å·²è¢«æ‹’ç»ã€‚',403); } catch { return fail('è¯·æ±‚æ¥æºæ— æ•ˆã€‚',403); }
  }
  let b = {};
  if (['POST','PUT','PATCH'].includes(method)) {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 5 * 1024 * 1024) return fail('è¯·æ±‚å†…å®¹è¶…è¿‡ 5 MBï¼Œè¯·ç¼©å° CSV æ–‡ä»¶æˆ–åˆ†æ‰¹å¯¼å…¥ã€‚', 413);
    try { b = raw ? JSON.parse(raw) : {}; } catch { return fail('è¯·æ±‚å†…å®¹ä¸æ˜¯æœ‰æ•ˆ JSONã€‚'); }
  }
  if (method === 'GET' && path === '/health') return json({ ok: true, app: env.APP_NAME || 'Restaurant Mini ERP', time: new Date().toISOString() });
  if (method === 'POST' && path === '/auth/bootstrap') return await authBootstrap(request,db,env,b);
  if (method === 'POST' && path === '/auth/login') return await authLogin(request,db,b);
  const auth = await currentUser(request,db);
  if (!auth) return fail('ç™»å½•å·²è¿‡æœŸæˆ–å°šæœªç™»å½•ï¼Œè¯·é‡æ–°ç™»å½•ã€‚',401);
  b.__auth = auth;
  if (auth.must_change_password && !['/auth/me','/auth/change-password','/auth/logout'].includes(path)) return fail('é¦–æ¬¡ç™»å½•å¿…é¡»å…ˆä¿®æ”¹åˆå§‹å¯†ç ã€‚',403);
  if (method === 'GET' && path === '/auth/me') return json({user:{id:auth.id,username:auth.username,display_name:auth.display_name,role:auth.role,must_change_password:!!auth.must_change_password}});
  if (method === 'POST' && path === '/auth/change-password') {
    const fresh=await one(db,'SELECT * FROM app_users WHERE id=? AND is_active=1',auth.id),next=String(b.new_password||'');
    if(next.length<12)return fail('æ–°å¯†ç è‡³å°‘éœ€è¦ 12 ä½ã€‚');
    if(!fresh.must_change_password){const check=await passwordHash(String(b.current_password||''),fresh.password_salt);if(!safeEqual(check.hash,fresh.password_hash))return fail('å½“å‰å¯†ç ä¸æ­£ç¡®ã€‚',403);}
    const h=await passwordHash(next);
    const token=cookieValue(request,'erp_session');
    const tokenHash=token?await sha256(token):'';
    await db.batch([
      db.prepare('UPDATE app_users SET password_salt=?,password_hash=?,must_change_password=0,updated_at=CURRENT_TIMESTAMP WHERE id=?').bind(h.salt,h.hash,auth.id),
      db.prepare('DELETE FROM app_sessions WHERE user_id=? AND token_hash<>?').bind(auth.id,tokenHash),
      db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'change_password','app_user',auth.id,'{}')
    ]);
    return json({success:true});
  }
  if (method === 'POST' && path === '/auth/logout') {
    const token=cookieValue(request,'erp_session'); if(token) await db.prepare('DELETE FROM app_sessions WHERE token_hash=?').bind(await sha256(token)).run();
    const response=json({success:true}); const h=new Headers(response.headers); h.append('Set-Cookie',sessionCookie(request,'',0)); return new Response(response.body,{status:200,headers:h});
  }
  const ownerOnly = path === '/users' || path.startsWith('/users/') || path === '/accounts' || path.startsWith('/finance/') || path === '/expenses' || path.startsWith('/expenses/') || (method !== 'GET' && path.startsWith('/ap/'));
  const financialRead = path.startsWith('/ap/') || path === '/accounts' || path.startsWith('/finance/') || path === '/expenses' || path === '/reports/summary' || path === '/audit';
  if (ownerOnly && auth.role !== 'owner') return fail('æ­¤æ“ä½œä»…é™è€æ¿è´¦å·ã€‚',403);
  if (financialRead && auth.role === 'staff') return fail('æ­¤èµ„æ–™éœ€è¦åº—é•¿æˆ–è€æ¿æƒé™ã€‚',403);
  if (auth.role === 'staff' && (path === '/recipes' || path.startsWith('/recipes/') || path === '/sales/mappings' || path === '/sales/batches' || path.startsWith('/sales/batches/') || /^\/purchase-orders\/\d+\/receipt-lines$/.test(path))) return fail('é”€å”®é…æ–¹ã€SKU æ˜ å°„ã€æ¯æ—¥é”€å”®ç»“å•å’Œé‡‡è´­é€€è´§æ˜Žç»†ä»…é™åº—é•¿æˆ–è€æ¿æŸ¥çœ‹ã€‚',403);
  if (path.startsWith('/exports/')) { const exportType=path.slice('/exports/'.length); if (['expenses','finance'].includes(exportType) && auth.role!=='owner') return fail('æ”¯å‡ºå’Œè´¦æˆ·äº¤æ˜“å¯¼å‡ºä»…é™è€æ¿è´¦å·ã€‚',403); if (['ap','purchases','receipts','supplier_returns','sales','sales_consumption','weekly_targets','counts','movements','items','suppliers'].includes(exportType) && auth.role==='staff') return fail('æ­¤å¯¼å‡ºåŒ…å«æˆæœ¬ã€ä¾›åº”å•†æˆ–ç®¡ç†èµ„æ–™ï¼Œéœ€è¦åº—é•¿æˆ–è€æ¿æƒé™ã€‚',403); }
  const staffAllowedWrites = method === 'POST' && ['/purchase-orders','/purchase-orders/bulk-by-supplier','/receipts','/stock-counts'].includes(path);
  if (method !== 'GET' && auth.role === 'staff' && !staffAllowedWrites) return fail('å‘˜å·¥è´¦å·ä»…å¯å½•å…¥é‡‡è´­å•ã€é‡‡è´­æ”¶è´§å’Œç›˜ç‚¹è‰ç¨¿ï¼›å…¶ä»–æ“ä½œéœ€è¦åº—é•¿æˆ–è€æ¿æƒé™ã€‚',403);
  if (method !== 'GET' && auth.role !== 'staff' && auth.role !== 'owner' && auth.role !== 'manager') return fail('æƒé™ä¸è¶³ã€‚',403);
  if (method === 'GET' && path === '/users') return json(await rows(db,'SELECT id,username,display_name,role,is_active,must_change_password,created_at FROM app_users ORDER BY id'));
  if (method === 'POST' && path === '/users') {
    const username=s(b.username),display=s(b.display_name)||username,password=String(b.password||''),role=s(b.role);
    if(!/^[A-Za-z0-9._-]{3,40}$/.test(username)||password.length<12||!['owner','manager','staff'].includes(role))return fail('è´¦å·æ ¼å¼ã€å¯†ç é•¿åº¦æˆ–è§’è‰²æ— æ•ˆã€‚');
    const h=await passwordHash(password); const r=await db.prepare(`INSERT INTO app_users(username,display_name,password_salt,password_hash,role,must_change_password) VALUES(?,?,?,?,?,1)`).bind(username,display,h.salt,h.hash,role).run();
    await db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'create_user','app_user',r.meta.last_row_id,JSON.stringify({username,role})).run(); return json({id:r.meta.last_row_id},201);
  }
  const userMatch=path.match(/^\/users\/(\d+)$/);
  if(method==='PUT'&&userMatch){
    const id=Number(userMatch[1]),target=await one(db,'SELECT id,role,is_active FROM app_users WHERE id=?',id);
    if(!target)return fail('æ‰¾ä¸åˆ°å‘˜å·¥ã€‚',404);
    const role=s(b.role);if(!['owner','manager','staff'].includes(role))return fail('è§’è‰²æ— æ•ˆã€‚');
    const active=b.is_active===false?0:1,resetPassword=String(b.reset_password||'');
    if(resetPassword&&resetPassword.length<12)return fail('é‡è®¾å¯†ç è‡³å°‘éœ€è¦ 12 ä½ã€‚');
    if(id===auth.id&&(active===0||role!=='owner'||resetPassword))return fail('ä¸èƒ½åœç”¨ã€é™ä½Žæˆ–é‡è®¾å½“å‰ç™»å½•è€æ¿è´¦å·ï¼›è¯·ä½¿ç”¨ä¸ªäººä¿®æ”¹å¯†ç åŠŸèƒ½ã€‚',403);
    if(target.role==='owner'&&(active===0||role!=='owner')){const owners=await one(db,`SELECT COUNT(*) n FROM app_users WHERE role='owner' AND is_active=1`);if(n(owners?.n)<=1)return fail('ç³»ç»Ÿå¿…é¡»è‡³å°‘ä¿ç•™ä¸€åå¯ç”¨ä¸­çš„è€æ¿è´¦å·ã€‚',409);}
    const resetHash=resetPassword?await passwordHash(resetPassword):null;
    const stmts=[db.prepare(`UPDATE app_users SET display_name=?,role=?,is_active=?,password_salt=COALESCE(?,password_salt),password_hash=COALESCE(?,password_hash),must_change_password=CASE WHEN ?=1 THEN 1 ELSE must_change_password END,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(s(b.display_name)||'æœªå‘½åå‘˜å·¥',role,active,resetHash?.salt||null,resetHash?.hash||null,resetPassword?1:0,id),db.prepare('DELETE FROM app_sessions WHERE user_id=?').bind(id),db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),resetPassword?'reset_user_password':'update_user','app_user',id,JSON.stringify({role,is_active:active===1,password_reset:!!resetPassword}))];
    await db.batch(stmts);return json({success:true,password_reset:!!resetPassword});
  }
  if (method === 'GET' && path === '/dashboard') { const data=await dashboard(db); if(auth.role==='staff'){data.stock_value_cents=null;data.purchase_today_cents=null;data.expenses_today_cents=null;data.sales_batch_count=null;} return json(data); }
  if (method === 'GET' && path === '/reports/inventory-reconciliation') {
    if (auth.role === 'staff') return fail('æ­¤èµ„æ–™éœ€è¦åº—é•¿æˆ–è€æ¿æƒé™ã€‚',403);
    return json(await rows(db,`SELECT i.sku,i.name AS item_name,i.base_unit,l.name AS warehouse,COALESCE(b.quantity,0) AS balance_qty,COALESCE(SUM(m.quantity),0) AS ledger_qty,ROUND(COALESCE(b.quantity,0)-COALESCE(SUM(m.quantity),0),6) AS difference_qty FROM items i CROSS JOIN locations l LEFT JOIN stock_balances b ON b.item_id=i.id AND b.location_id=l.id LEFT JOIN stock_movements m ON m.item_id=i.id AND m.location_id=l.id WHERE i.is_active=1 AND l.is_active=1 GROUP BY i.id,l.id HAVING ABS(COALESCE(b.quantity,0)-COALESCE(SUM(m.quantity),0))>0.000001 ORDER BY l.name,i.name`));
  }
  const productionResponse = await handleProductionRoute({db,method,path,body:b,auth});
  if (productionResponse) return productionResponse;
  if (method === 'POST' && path === '/imports/items') {
    const list = Array.isArray(b.rows) ? b.rows : [];
    if (!list.length || list.length > 500) return fail('æ¯æ¬¡è¯·å¯¼å…¥ 1â€“500 è¡Œè´§å“èµ„æ–™ã€‚');
    const seen = new Set(), clean = [];
    for (let i = 0; i < list.length; i++) {
      const x = list[i] || {}, sku = s(x.sku), name = s(x.name), unit = s(x.base_unit);
      if (!sku || !name || !unit) return fail(`ç¬¬ ${i+2} è¡Œï¼šSKUã€è´§å“åç§°ã€åŸºæœ¬å•ä½å¿…å¡«ã€‚`);
      if (seen.has(sku)) return fail(`CSV å†… SKU é‡å¤ï¼š${sku}ã€‚è¯·å…ˆä¿®æ­£æ–‡ä»¶ã€‚`);
      seen.add(sku);
      const vals = ['purchase_to_base','min_stock','safety_stock','target_stock','last_unit_cost_rm','shelf_life_days'].map(k => x[k] === '' || x[k] == null ? null : Number(x[k]));
      if (vals.some(v => v !== null && !Number.isFinite(v))) return fail(`ç¬¬ ${i+2} è¡Œï¼šæ•°é‡æˆ–æˆæœ¬ä¸æ˜¯æœ‰æ•ˆæ•°å­—ã€‚`);
      if ((vals[0] !== null && vals[0] <= 0) || vals.slice(1,5).some(v => v !== null && v < 0)) return fail(`ç¬¬ ${i+2} è¡Œï¼šæ¢ç®—æ¯”ä¾‹å¿…é¡»å¤§äºŽ 0ï¼Œåº“å­˜/æˆæœ¬ä¸èƒ½å°äºŽ 0ã€‚`);
      clean.push({sku,name,unit,category:s(x.category),purchase_unit:s(x.purchase_unit),purchase_to_base:vals[0] ?? 1,min_stock:vals[1] ?? 0,safety_stock:vals[2] ?? 0,target_stock:vals[3] ?? 0,last_unit_cost_cents:Math.round((vals[4] ?? 0)*100),shelf_life_days:vals[5],default_supplier:s(x.default_supplier),storage_location:s(x.storage_location),notes:s(x.notes)});
    }
    for (const x of clean) {
      const existing=await one(db,'SELECT id,base_unit FROM items WHERE sku=?',x.sku);
      if(existing && existing.base_unit!==x.unit){
        const used=await one(db,`SELECT (EXISTS(SELECT 1 FROM stock_movements WHERE item_id=?)) OR (EXISTS(SELECT 1 FROM recipe_lines WHERE item_id=?)) OR (EXISTS(SELECT 1 FROM purchase_order_items WHERE item_id=? AND received_qty>0)) OR (EXISTS(SELECT 1 FROM stock_balances WHERE item_id=? AND ABS(quantity)>0.000001)) AS used`,existing.id,existing.id,existing.id,existing.id);
        if(n(used?.used))return fail(`SKU ${x.sku} å·²æœ‰åº“å­˜æˆ–åŽ†å²è®°å½•ï¼Œä¸èƒ½é€šè¿‡ CSV æ›´æ”¹åŸºæœ¬å•ä½ã€‚è¯·ä¿ç•™æ—§ SKU å¹¶å»ºç«‹æ–° SKUã€‚`,409);
      }
    }
    const cats = [...new Set(clean.map(x=>x.category).filter(Boolean))];
    const prepared = [];
    for (let i=0;i<clean.length;i++) {
      const x=clean[i];
      const existingItem=await one(db,'SELECT id,base_unit FROM items WHERE sku=?',x.sku);
      if(existingItem && existingItem.base_unit!==x.unit){
        const used=await one(db,`SELECT (EXISTS(SELECT 1 FROM stock_movements WHERE item_id=?)) OR (EXISTS(SELECT 1 FROM recipe_lines WHERE item_id=?)) OR (EXISTS(SELECT 1 FROM purchase_order_items WHERE item_id=? AND received_qty>0)) OR (EXISTS(SELECT 1 FROM stock_balances WHERE item_id=? AND ABS(quantity)>0.000001)) AS used`,existingItem.id,existingItem.id,existingItem.id,existingItem.id);
        if(Number(used?.used))return fail(`SKU ${x.sku} å·²æœ‰åº“å­˜æˆ–åŽ†å²ä¸šåŠ¡è®°å½•ï¼Œä¸èƒ½é€šè¿‡ CSV æ›´æ”¹åŸºæœ¬å•ä½ã€‚è¯·å»ºç«‹æ–° SKU å¹¶æŒ‰ç›˜ç‚¹æµç¨‹è¿ç§»ã€‚`,409);
      }
      let supplierId=null;
      if (x.default_supplier) {
        const sup=await one(db,'SELECT id FROM suppliers WHERE name=? COLLATE NOCASE AND is_active=1 ORDER BY id LIMIT 1',x.default_supplier);
        if (!sup) return fail(`SKU ${x.sku}ï¼šæ‰¾ä¸åˆ°ä¾›åº”å•†ã€Œ${x.default_supplier}ã€ï¼Œè¯·å…ˆå¯¼å…¥æˆ–å»ºç«‹ä¾›åº”å•†ã€‚`);
        supplierId=sup.id;
      }
      prepared.push(db.prepare(`INSERT INTO items(sku,name,category_id,base_unit,purchase_unit,purchase_to_base,min_stock,safety_stock,target_stock,default_supplier_id,storage_location,shelf_life_days,last_unit_cost_cents,notes)
        VALUES(?,?,(SELECT id FROM categories WHERE name=?),?,?,?,?,?,?,?, ?,?,?,?)
        ON CONFLICT(sku) DO UPDATE SET name=excluded.name,category_id=excluded.category_id,base_unit=excluded.base_unit,purchase_unit=excluded.purchase_unit,purchase_to_base=excluded.purchase_to_base,min_stock=excluded.min_stock,safety_stock=excluded.safety_stock,target_stock=excluded.target_stock,default_supplier_id=excluded.default_supplier_id,storage_location=excluded.storage_location,shelf_life_days=excluded.shelf_life_days,last_unit_cost_cents=excluded.last_unit_cost_cents,notes=excluded.notes,is_active=1,updated_at=CURRENT_TIMESTAMP`)
        .bind(x.sku,x.name,x.category,x.unit,x.purchase_unit||null,x.purchase_to_base,x.min_stock,x.safety_stock,x.target_stock,supplierId,x.storage_location||null,x.shelf_life_days,x.last_unit_cost_cents,x.notes||null));
    }
    const importStatements=cats.map(name=>db.prepare('INSERT OR IGNORE INTO categories(name) VALUES(?)').bind(name));
    importStatements.push(...prepared);
    importStatements.push(db.prepare('INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)').bind(actor(b),'csv_import','items',JSON.stringify({rows:clean.length,skus:clean.map(x=>x.sku)})));
    await db.batch(importStatements);
    return json({success:true,processed:clean.length,created_or_updated:clean.length});
  }
  if (method === 'POST' && path === '/imports/opening-stock') {
    if (auth.role !== 'owner') return fail('æœŸåˆåº“å­˜å¯¼å…¥ä»…é™è€æ¿è´¦å·ã€‚',403);
    const list=Array.isArray(b.rows)?b.rows:[];
    if(!list.length||list.length>500)return fail('æ¯æ¬¡è¯·å¯¼å…¥ 1â€“500 è¡ŒæœŸåˆåº“å­˜ã€‚');
    const seen=new Set(),prepared=[];
    for(let i=0;i<list.length;i++){
      const x=list[i]||{},sku=s(x.sku),warehouse=s(x.warehouse),qty=Number(x.quantity),cost=x.unit_cost_rm===''||x.unit_cost_rm==null?0:Number(x.unit_cost_rm);
      if(!sku||!warehouse||!Number.isFinite(qty)||qty<0||!Number.isFinite(cost)||cost<0)return fail(`ç¬¬ ${i+2} è¡Œï¼šSKUã€ä»“åº“å¿…å¡«ï¼›æ•°é‡å’Œæˆæœ¬å¿…é¡»æ˜¯å¤§äºŽæˆ–ç­‰äºŽ 0 çš„æ•°å­—ã€‚`);
      const key=sku+'::'+warehouse;if(seen.has(key))return fail(`CSV å†…é‡å¤çš„ SKU/ä»“åº“ç»„åˆï¼š${key}ã€‚`);seen.add(key);
      const item=await one(db,'SELECT id,last_unit_cost_cents FROM items WHERE sku=? AND is_active=1',sku);
      if(!item)return fail(`ç¬¬ ${i+2} è¡Œï¼šæ‰¾ä¸åˆ°å¯ç”¨ä¸­çš„ SKU ${sku}ï¼Œè¯·å…ˆå¯¼å…¥è´§å“èµ„æ–™ã€‚`);
      const loc=await one(db,'SELECT id FROM locations WHERE name=? AND is_active=1',warehouse);
      if(!loc)return fail(`ç¬¬ ${i+2} è¡Œï¼šæ‰¾ä¸åˆ°ä»“åº“ã€Œ${warehouse}ã€ï¼Œè¯·å…ˆåœ¨ç³»ç»Ÿå»ºç«‹ä»“åº“ã€‚`);
      const bal=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',item.id,loc.id);
      const history=await one(db,'SELECT id FROM stock_movements WHERE item_id=? AND location_id=? LIMIT 1',item.id,loc.id);
      if(n(bal?.quantity)!==0 || history)return fail(`SKU ${sku} åœ¨ã€Œ${warehouse}ã€å·²æœ‰åº“å­˜æˆ–åŽ†å²æµæ°´ï¼Œä¸å…è®¸å†æ¬¡å¯¼å…¥æœŸåˆåº“å­˜ï¼Œä»¥å…é‡å¤å…¥è´¦ã€‚`);
      prepared.push({item_id:item.id,location_id:loc.id,quantity:qty,unit_cost_cents:Math.round(cost*100),batch_code:s(x.batch_code)||null,expiry_date:s(x.expiry_date)||null,reason:s(x.reason)||'CSV æœŸåˆåº“å­˜å¯¼å…¥'});
    }
    const stmts=[];
    for(const x of prepared){if(x.quantity===0)continue;stmts.push(db.prepare('INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,?) ON CONFLICT(item_id,location_id) DO UPDATE SET quantity=excluded.quantity,updated_at=CURRENT_TIMESTAMP WHERE stock_balances.quantity=0').bind(x.item_id,x.location_id,x.quantity));stmts.push(db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'));stmts.push(db.prepare('DELETE FROM posting_assertions'));stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,unit_cost_cents,batch_code,expiry_date,reason,performed_by,reference_type) VALUES(?,?,'opening',?,?,?,?,?,?, 'csv_import')`).bind(x.item_id,x.location_id,x.quantity,x.unit_cost_cents,x.batch_code,x.expiry_date,x.reason,actor(b)));}
    stmts.push(db.prepare('INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)').bind(actor(b),'csv_import','opening_stock',JSON.stringify({rows:prepared.length,nonzero_rows:prepared.filter(x=>x.quantity>0).length})));
    if(stmts.length)await db.batch(stmts);
    return json({success:true,processed:prepared.length,stock_rows:prepared.filter(x=>x.quantity>0).length});
  }
  if (method === 'POST' && path === '/imports/suppliers') {
    const list = Array.isArray(b.rows) ? b.rows : [];
    if (!list.length || list.length > 500) return fail('æ¯æ¬¡è¯·å¯¼å…¥ 1â€“500 è¡Œä¾›åº”å•†èµ„æ–™ã€‚');
    const seen=new Set(), stmts=[];
    for(let i=0;i<list.length;i++){
      const x=list[i]||{}, name=s(x.name);
      if(!name)return fail(`ç¬¬ ${i+2} è¡Œï¼šä¾›åº”å•†åç§°å¿…å¡«ã€‚`);
      const supplierKey=name.toLocaleLowerCase('en-US'); if(seen.has(supplierKey))return fail(`CSV å†…ä¾›åº”å•†åç§°é‡å¤ï¼š${name}ã€‚è¯·å…ˆä¿®æ­£æ–‡ä»¶ã€‚`); seen.add(supplierKey);
      const lead=x.lead_time_days===''||x.lead_time_days==null?1:Number(x.lead_time_days);
      if(!Number.isInteger(lead)||lead<0)return fail(`ç¬¬ ${i+2} è¡Œï¼šäº¤è´§å¤©æ•°å¿…é¡»æ˜¯å¤§äºŽæˆ–ç­‰äºŽ 0 çš„æ•´æ•°ã€‚`);
      const matches=await rows(db,'SELECT id FROM suppliers WHERE lower(trim(name))=lower(trim(?)) ORDER BY id LIMIT 2',name);
      if(matches.length>1)return fail(`ç³»ç»Ÿä¸­å·²ç»å­˜åœ¨å¤šæ¡åŒåä¾›åº”å•†ã€Œ${name}ã€ï¼Œè¯·å…ˆæ•´ç†é‡å¤ä¾›åº”å•†å†å¯¼å…¥ã€‚`,409);
      const existing=matches[0];
      if(existing) stmts.push(db.prepare('UPDATE suppliers SET contact_person=?,phone=?,email=?,address=?,payment_terms=?,lead_time_days=?,notes=?,is_active=1 WHERE id=?').bind(s(x.contact_person)||null,s(x.phone)||null,s(x.email)||null,s(x.address)||null,s(x.payment_terms)||null,lead,s(x.notes)||null,existing.id));
      else stmts.push(db.prepare('INSERT INTO suppliers(name,contact_person,phone,email,address,payment_terms,lead_time_days,notes) VALUES(?,?,?,?,?,?,?,?)').bind(name,s(x.contact_person)||null,s(x.phone)||null,s(x.email)||null,s(x.address)||null,s(x.payment_terms)||null,lead,s(x.notes)||null));
    }
    stmts.push(db.prepare('INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)').bind(actor(b),'csv_import','suppliers',JSON.stringify({rows:list.length,names:[...seen]})));
    await db.batch(stmts);
    return json({success:true,processed:list.length,created_or_updated:list.length});
  }
  if (method === 'GET' && path.startsWith('/exports/')) {
    const type = path.slice('/exports/'.length);
    const from = s(url.searchParams.get('from'));
    const to = s(url.searchParams.get('to'));
    const dateFilter = (column) => ({ sql: ` WHERE (?='' OR date(${column})>=date(?)) AND (?='' OR date(${column})<=date(?))`, args: [from, from, to, to] });
    const exports = {
      items: {
        sql: `SELECT i.id,i.sku,i.name,c.name AS category,i.base_unit,i.purchase_unit,i.purchase_to_base,i.min_stock,i.safety_stock,i.target_stock,COALESCE(s.name,'') AS default_supplier,i.storage_location,i.shelf_life_days,ROUND(i.last_unit_cost_cents/100.0,2) AS last_unit_cost_rm,i.is_active,i.notes,i.created_at,i.updated_at FROM items i LEFT JOIN categories c ON c.id=i.category_id LEFT JOIN suppliers s ON s.id=i.default_supplier_id ORDER BY i.name`, args: []
      },
      inventory: {
        sql: `SELECT i.sku,i.name AS item_name,c.name AS category,l.name AS warehouse,i.base_unit,COALESCE(b.quantity,0) AS current_quantity,i.min_stock,i.target_stock,ROUND(i.last_unit_cost_cents/100.0,2) AS unit_cost_rm,ROUND(COALESCE(b.quantity,0)*i.last_unit_cost_cents/100.0,2) AS stock_value_rm,b.updated_at FROM items i CROSS JOIN locations l LEFT JOIN categories c ON c.id=i.category_id LEFT JOIN stock_balances b ON b.item_id=i.id AND b.location_id=l.id WHERE i.is_active=1 AND l.is_active=1 ORDER BY l.name,i.name`, args: []
      },
      movements: {
        sql: `SELECT m.id,m.created_at,i.sku,i.name AS item_name,l.name AS warehouse,i.base_unit,m.movement_type,m.quantity,ROUND(m.unit_cost_cents/100.0,2) AS unit_cost_rm,m.reference_type,m.reference_id,m.batch_code,m.expiry_date,m.reason,m.performed_by FROM stock_movements m JOIN items i ON i.id=m.item_id JOIN locations l ON l.id=m.location_id`, dateColumn: 'm.created_at', order: ' ORDER BY m.created_at DESC,m.id DESC'
      },
      suppliers: {
        sql: `SELECT id,name,contact_person,phone,email,address,payment_terms,lead_time_days,notes,is_active,created_at FROM suppliers ORDER BY name`, args: []
      },
      purchases: {
        sql: `SELECT p.po_number,p.order_date,p.expected_date,p.status,s.name AS supplier,i.sku,i.name AS item_name,i.base_unit,li.ordered_qty,li.received_qty,(li.ordered_qty-li.received_qty) AS outstanding_qty,ROUND(li.unit_cost_cents/100.0,2) AS unit_cost_rm,ROUND(li.line_total_cents/100.0,2) AS line_total_rm,p.created_by,p.notes FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id JOIN purchase_order_items li ON li.purchase_order_id=p.id JOIN items i ON i.id=li.item_id`, dateColumn: 'p.order_date', order: ' ORDER BY p.order_date DESC,p.po_number'
      },
      counts: {
        sql: `SELECT c.count_number,c.created_at,c.counted_at,c.status,c.counted_by,l.name AS warehouse,i.sku,i.name AS item_name,i.base_unit,ci.system_qty,ci.counted_qty,ci.variance_qty,c.notes FROM stock_counts c JOIN locations l ON l.id=c.location_id JOIN stock_count_items ci ON ci.stock_count_id=c.id JOIN items i ON i.id=ci.item_id`, dateColumn: 'c.created_at', order: ' ORDER BY c.created_at DESC,c.count_number,i.name'
      },
      expenses: {
        sql: `SELECT e.expense_date,e.category,e.description,ROUND(e.amount_cents/100.0,2) AS amount_rm,s.name AS supplier,e.status,e.reference_no,e.created_by,e.created_at FROM expenses e LEFT JOIN suppliers s ON s.id=e.supplier_id`, dateColumn: 'e.expense_date', order: ' ORDER BY e.expense_date DESC,e.id DESC'
      },
      finance: {
        sql: `SELECT t.transaction_date,a.name AS account,a.account_type,t.direction,t.category,t.description,ROUND(t.amount_cents/100.0,2) AS amount_rm,t.reference_no,t.reconciled,t.created_at FROM finance_transactions t JOIN finance_accounts a ON a.id=t.account_id`, dateColumn: 't.transaction_date', order: ' ORDER BY t.transaction_date DESC,t.id DESC'
      },
      sales: {
        sql: `SELECT b.batch_no,b.source,b.sale_date,l.name AS warehouse,b.row_count,b.product_count,b.total_quantity,ROUND(b.total_sales_cents/100.0,2) AS sales_rm,b.status,b.posted_at,b.reversed_at,u.display_name AS imported_by FROM daily_sales_batches b JOIN locations l ON l.id=b.location_id LEFT JOIN app_users u ON u.id=b.imported_by`, dateColumn: 'b.sale_date', order: ' ORDER BY b.sale_date DESC,b.id DESC'
      },
      sales_consumption: {
        sql: `SELECT b.batch_no,b.sale_date,i.sku,i.name AS ingredient,i.base_unit,l.name AS warehouse,SUM(c.quantity) AS consumed_qty,ROUND(c.unit_cost_cents/100.0,2) AS unit_cost_rm FROM daily_sales_consumptions c JOIN daily_sales_batches b ON b.id=c.batch_id JOIN items i ON i.id=c.item_id JOIN locations l ON l.id=c.location_id GROUP BY b.id,c.item_id,c.unit_cost_cents`, dateColumn: 'b.sale_date', order: ' ORDER BY b.sale_date DESC,i.name'
      },
      receipts: {
        sql: `SELECT r.receipt_no,r.receipt_date,p.po_number,s.name AS supplier,l.name AS warehouse,r.delivery_note_no,i.sku,i.name AS item_name,i.base_unit,rl.received_purchase_qty,rl.purchase_unit,rl.conversion_factor,rl.received_qty AS received_base_qty,ROUND(rl.unit_cost_cents/100.0,2) AS base_unit_cost_rm,ROUND(r.total_cents/100.0,2) AS receipt_total_rm,r.status FROM purchase_receipts r JOIN purchase_orders p ON p.id=r.purchase_order_id JOIN suppliers s ON s.id=p.supplier_id JOIN locations l ON l.id=r.location_id JOIN purchase_receipt_lines rl ON rl.receipt_id=r.id JOIN items i ON i.id=rl.item_id`, dateColumn: 'r.receipt_date', order: ' ORDER BY r.receipt_date DESC,r.id DESC'
      },
      supplier_returns: {
        sql: `SELECT r.return_no,r.return_date,p.po_number,s.name AS supplier,l.name AS warehouse,i.sku,i.name AS item_name,i.base_unit,rl.quantity,ROUND(rl.unit_cost_cents/100.0,2) AS unit_cost_rm,ROUND(r.total_cents/100.0,2) AS return_total_rm,r.status,r.reason FROM supplier_returns r JOIN purchase_orders p ON p.id=r.purchase_order_id JOIN suppliers s ON s.id=r.supplier_id JOIN locations l ON l.id=r.location_id JOIN supplier_return_lines rl ON rl.return_id=r.id JOIN items i ON i.id=rl.item_id`, dateColumn: 'r.return_date', order: ' ORDER BY r.return_date DESC,r.id DESC'
      },
      ap: {
        sql: `SELECT e.entry_date,e.entry_no,s.name AS supplier,e.entry_type,e.due_date,ROUND(e.amount_cents/100.0,2) AS amount_rm,e.source_type,e.source_id,e.notes FROM ap_entries e JOIN suppliers s ON s.id=e.supplier_id`, dateColumn: 'e.entry_date', order: ' ORDER BY e.entry_date DESC,e.id DESC'
      },
      weekly_targets: {
        sql: `SELECT i.sku,i.name AS item_name,i.base_unit,w.weekday,w.target_qty FROM weekly_stock_targets w JOIN items i ON i.id=w.item_id`, args: [], order: ' ORDER BY i.name,w.weekday'
      }
    };
    const spec = exports[type];
    if (!spec) return fail('ä¸æ”¯æŒçš„å¯¼å‡ºç±»åž‹ã€‚', 404);
    let sql = spec.sql, args = [];
    if (spec.dateColumn) { const f = dateFilter(spec.dateColumn); sql += f.sql; args = f.args; }
    if (spec.order) sql += spec.order;
    return json(await rows(db, sql, ...args));
  }

  if (path === '/items' && method === 'GET') {
    const includeInactive = url.searchParams.get('all') === '1' && auth.role !== 'staff';
    const list = await rows(db, `SELECT i.*,c.name category_name,s.name supplier_name,
      COALESCE((SELECT SUM(quantity) FROM stock_balances WHERE item_id=i.id),0) current_stock
      FROM items i LEFT JOIN categories c ON c.id=i.category_id LEFT JOIN suppliers s ON s.id=i.default_supplier_id
      ${includeInactive ? '' : 'WHERE i.is_active=1'} ORDER BY i.is_active DESC,i.name`);
    if(auth.role==='staff') for(const x of list) x.last_unit_cost_cents=null;
    return json(list);
  }
  if (path === '/items' && method === 'POST') {
    const sku=s(b.sku), factor=n(b.purchase_to_base,1), min=n(b.min_stock), safety=n(b.safety_stock), target=n(b.target_stock), cost=Math.round(n(b.last_unit_cost_cents));
    if (!sku || !s(b.name) || !s(b.base_unit)) return fail('è´§å“ SKUã€åç§°å’ŒåŸºæœ¬å•ä½å¿…å¡«ã€‚');
    if (sku.length>80 || s(b.name).length>160 || !Number.isFinite(factor) || factor<=0 || !Number.isFinite(min) || min<0 || !Number.isFinite(safety) || safety<0 || !Number.isFinite(target) || target<0 || !Number.isSafeInteger(cost) || cost<0) return fail('SKUã€è´§å“åç§°ã€å•ä½æ¢ç®—ã€åº“å­˜ç›®æ ‡æˆ–æˆæœ¬æ ¼å¼æ— æ•ˆã€‚');
    const stmt=db.prepare(`INSERT INTO items(sku,name,category_id,base_unit,purchase_unit,purchase_to_base,min_stock,safety_stock,target_stock,default_supplier_id,storage_location,shelf_life_days,last_unit_cost_cents,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(sku,s(b.name),n(b.category_id)||null,s(b.base_unit),s(b.purchase_unit)||null,factor,min,safety,target,n(b.default_supplier_id)||null,s(b.storage_location)||null,n(b.shelf_life_days)||null,cost,s(b.notes)||null);
    const r=await db.batch([
      stmt,
      db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json)
        SELECT ?,?,'item',id,? FROM items WHERE sku=?`).bind(actor(b),'create',JSON.stringify({sku,name:s(b.name)}),sku)
    ]);
    return json({ id:r[0]?.meta?.last_row_id },201);
  }
  if (path.startsWith('/items/') && method === 'PUT') {
    const id=n(path.split('/')[2]), current=await one(db,'SELECT * FROM items WHERE id=?',id);
    if(!current)return fail('æ‰¾ä¸åˆ°è¯¥åº“å­˜è´§å“ã€‚',404);
    const sku=s(b.sku), factor=n(b.purchase_to_base,1), min=n(b.min_stock), safety=n(b.safety_stock), target=n(b.target_stock), cost=Math.round(n(b.last_unit_cost_cents));
    if(!sku||!s(b.name)||!s(b.base_unit)||sku.length>80||s(b.name).length>160||!Number.isFinite(factor)||factor<=0||min<0||safety<0||target<0||!Number.isSafeInteger(cost)||cost<0)return fail('SKUã€åç§°ã€å•ä½æ¢ç®—ã€åº“å­˜ç›®æ ‡æˆ–æˆæœ¬æ— æ•ˆã€‚');
    if(s(b.base_unit)!==current.base_unit){
      const used=await one(db,`SELECT (EXISTS(SELECT 1 FROM stock_movements WHERE item_id=?)) OR (EXISTS(SELECT 1 FROM recipe_lines WHERE item_id=?)) OR (EXISTS(SELECT 1 FROM purchase_order_items WHERE item_id=? AND received_qty>0)) OR (EXISTS(SELECT 1 FROM stock_balances WHERE item_id=? AND ABS(quantity)>0.000001)) AS used`,id,id,id,id);
      if(n(used?.used))return fail('è¯¥è´§å“å·²æœ‰åº“å­˜æˆ–åŽ†å²æµæ°´/é…æ–¹/æ”¶è´§ï¼Œä¸èƒ½æ›´æ”¹åŸºæœ¬å•ä½ã€‚è¯·æ–°å»ºæ–° SKUï¼Œå¹¶ä¿ç•™æ—§ SKU åŽ†å²ã€‚',409);
    }
    const isActive = b.is_active === undefined ? current.is_active : (b.is_active === false || b.is_active === 0 || b.is_active === 'false' || b.is_active === '0' ? 0 : 1);
    const stmts=[db.prepare(`UPDATE items SET sku=?,name=?,category_id=?,base_unit=?,purchase_unit=?,purchase_to_base=?,min_stock=?,safety_stock=?,target_stock=?,default_supplier_id=?,storage_location=?,shelf_life_days=?,last_unit_cost_cents=?,notes=?,is_active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(sku,s(b.name),n(b.category_id)||null,s(b.base_unit),s(b.purchase_unit)||null,factor,min,safety,target,n(b.default_supplier_id)||null,s(b.storage_location)||null,n(b.shelf_life_days)||null,cost,s(b.notes)||null,isActive,id),audit(db,actor(b),'update','item',id,{sku,name:s(b.name),is_active:isActive})];
    await db.batch(stmts); return json({success:true});
  }
  if (path === '/categories' && method === 'GET') return json(await rows(db,'SELECT * FROM categories ORDER BY name'));
  if (path === '/categories' && method === 'POST') { if(!s(b.name))return fail('åˆ†ç±»åç§°å¿…å¡«ã€‚'); const r=await db.prepare('INSERT INTO categories(name,description) VALUES(?,?)').bind(s(b.name),s(b.description)||null).run(); return json({id:r.meta.last_row_id},201); }
  if (path === '/suppliers' && method === 'GET') { const sql=auth.role==='staff'?'SELECT id,name,is_active,payment_terms,lead_time_days FROM suppliers WHERE is_active=1 ORDER BY name':(url.searchParams.get('all')==='1'?'SELECT * FROM suppliers ORDER BY is_active DESC,name':'SELECT * FROM suppliers WHERE is_active=1 ORDER BY name');return json(await rows(db,sql)); }
  if (path === '/suppliers' && method === 'POST') {
    const name=s(b.name),lead=Number(b.lead_time_days??1);
    if(!name||name.length>160||!Number.isInteger(lead)||lead<0)return fail('ä¾›åº”å•†åç§°å¿…å¡«ï¼ˆæœ€å¤š 160 å­—ï¼‰ï¼Œäº¤è´§å¤©æ•°å¿…é¡»æ˜¯éžè´Ÿæ•´æ•°ã€‚');
    const duplicate=await one(db,'SELECT id FROM suppliers WHERE lower(trim(name))=lower(trim(?)) LIMIT 1',name);
    if(duplicate)return fail('åŒåä¾›åº”å•†å·²å­˜åœ¨ã€‚è¯·ä½¿ç”¨çŽ°æœ‰ä¾›åº”å•†ï¼Œé¿å…ä¾›åº”å•†å¯¹è´¦åˆ†æˆå¤šä¸ªè´¦æˆ·ã€‚',409);
    const stmts=[db.prepare('INSERT INTO suppliers(name,contact_person,phone,email,address,payment_terms,lead_time_days,notes) VALUES(?,?,?,?,?,?,?,?)').bind(name,s(b.contact_person)||null,s(b.phone)||null,s(b.email)||null,s(b.address)||null,s(b.payment_terms)||null,lead,s(b.notes)||null),db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) SELECT ?,'create','supplier',id,? FROM suppliers WHERE lower(trim(name))=lower(trim(?))`).bind(actor(b),JSON.stringify({name}),name)];
    try{const r=await db.batch(stmts);return json({id:r[0]?.meta?.last_row_id},201);}catch(e){if(/ä¾›åº”å•†åç§°å·²å­˜åœ¨|UNIQUE constraint failed/i.test(String(e?.message||'')))return fail('åŒåä¾›åº”å•†å·²å­˜åœ¨ã€‚',409);throw e;}
  }
  const supplierMatch=path.match(/^\/suppliers\/(\d+)$/);
  if(supplierMatch&&method==='PUT'){
    const id=Number(supplierMatch[1]),name=s(b.name),lead=Number(b.lead_time_days??1),exists=await one(db,'SELECT id FROM suppliers WHERE id=?',id);
    if(!exists)return fail('æ‰¾ä¸åˆ°ä¾›åº”å•†ã€‚',404);
    if(!name||name.length>160||!Number.isInteger(lead)||lead<0)return fail('ä¾›åº”å•†åç§°å¿…å¡«ï¼ˆæœ€å¤š 160 å­—ï¼‰ï¼Œäº¤è´§å¤©æ•°å¿…é¡»æ˜¯éžè´Ÿæ•´æ•°ã€‚');
    const duplicate=await one(db,'SELECT id FROM suppliers WHERE lower(trim(name))=lower(trim(?)) AND id<>? LIMIT 1',name,id);
    if(duplicate)return fail('å¦ä¸€ä¸ªä¾›åº”å•†å·²ç»ä½¿ç”¨è¿™ä¸ªåç§°ã€‚',409);
    const active=b.is_active===false?0:1;
    try{await db.batch([db.prepare(`UPDATE suppliers SET name=?,contact_person=?,phone=?,email=?,address=?,payment_terms=?,lead_time_days=?,notes=?,is_active=? WHERE id=?`).bind(name,s(b.contact_person)||null,s(b.phone)||null,s(b.email)||null,s(b.address)||null,s(b.payment_terms)||null,lead,s(b.notes)||null,active,id),db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'update_supplier','supplier',id,JSON.stringify({is_active:active,name}))]);return json({success:true});}catch(e){if(/ä¾›åº”å•†åç§°å·²å­˜åœ¨|UNIQUE constraint failed/i.test(String(e?.message||'')))return fail('å¦ä¸€ä¸ªä¾›åº”å•†å·²ç»ä½¿ç”¨è¿™ä¸ªåç§°ã€‚',409);throw e;}
  }

  if (path === '/locations' && method === 'GET') return json(await rows(db,url.searchParams.get('all')==='1'?'SELECT * FROM locations ORDER BY is_active DESC,name':'SELECT * FROM locations WHERE is_active=1 ORDER BY name'));
  if (path === '/locations' && method === 'POST') {
    if(auth.role!=='owner')return fail('æ–°å¢žä»“åº“ä»…é™è€æ¿è´¦å·ã€‚',403);
    const name=s(b.name),type=s(b.location_type)||'warehouse';
    if(!name||!['warehouse','kitchen','bar','branch'].includes(type))return fail('ä»“åº“åç§°æˆ–ç±»åž‹æ— æ•ˆã€‚');
    const r=await db.prepare('INSERT INTO locations(name,location_type) VALUES(?,?)').bind(name,type).run();
    await db.prepare('INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)').bind(actor(b),'create_location','location',r.meta.last_row_id,JSON.stringify({name,type})).run();
    return json({id:r.meta.last_row_id},201);
  }
  const locationMatch=path.match(/^\/locations\/(\d+)$/);
  if(locationMatch&&method==='PUT'){
    if(auth.role!=='owner')return fail('ä¿®æ”¹ä»“åº“ä»…é™è€æ¿è´¦å·ã€‚',403);
    const id=Number(locationMatch[1]),name=s(b.name),type=s(b.location_type)||'warehouse',active=b.is_active===false?0:1;
    if(!name||!['warehouse','kitchen','bar','branch'].includes(type))return fail('ä»“åº“åç§°æˆ–ç±»åž‹æ— æ•ˆã€‚');
    const current=await one(db,'SELECT * FROM locations WHERE id=?',id);if(!current)return fail('æ‰¾ä¸åˆ°ä»“åº“ã€‚',404);
    if(!active){const stock=await one(db,'SELECT COALESCE(SUM(ABS(quantity)),0) qty FROM stock_balances WHERE location_id=?',id);const counts=await one(db,`SELECT COUNT(*) n FROM stock_counts WHERE location_id=? AND status='draft'`,id);if(n(stock?.qty)>0||n(counts?.n)>0)return fail('è¯¥ä»“åº“ä»æœ‰åº“å­˜æˆ–æœªå®Œæˆç›˜ç‚¹ï¼Œä¸èƒ½åœç”¨ã€‚',409);const enabled=await one(db,'SELECT COUNT(*) n FROM locations WHERE is_active=1');if(n(enabled?.n)<=1)return fail('è‡³å°‘ä¿ç•™ä¸€ä¸ªå¯ç”¨ä»“åº“ã€‚',409);}
    await db.prepare('UPDATE locations SET name=?,location_type=?,is_active=? WHERE id=?').bind(name,type,active,id).run();
    await db.prepare('INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)').bind(actor(b),'update_location','location',id,JSON.stringify({name,type,is_active:active})).run();return json({success:true});
  }
  if (path === '/movements' && method === 'GET') { const sql=auth.role==='staff'?`SELECT m.id,m.item_id,m.location_id,m.movement_type,m.quantity,NULL unit_cost_cents,m.reference_type,m.reference_id,m.batch_code,m.expiry_date,m.reason,m.performed_by,m.created_at,i.name item_name,i.base_unit,l.name location_name FROM stock_movements m JOIN items i ON i.id=m.item_id JOIN locations l ON l.id=m.location_id ORDER BY m.created_at DESC LIMIT 500`:`SELECT m.*,i.name item_name,i.base_unit,l.name location_name FROM stock_movements m JOIN items i ON i.id=m.item_id JOIN locations l ON l.id=m.location_id ORDER BY m.created_at DESC LIMIT 500`;return json(await rows(db,sql)); }
  if (path === '/movements' && method === 'POST') {
    if (b.movement_type !== 'waste') return fail('æœ¬ç³»ç»Ÿä¸æä¾›äººå·¥é”€å”®å‡ºåº“æˆ–ç›´æŽ¥æ”¹åº“å­˜ã€‚é”€å”®ç”±æ¯æ—¥ POS ç»“å•æŒ‰é…æ–¹æ‰£å‡ï¼›æœŸåˆåº“å­˜è¯·ä½¿ç”¨å¯¼å…¥ï¼Œåº“å­˜è°ƒæ•´è¯·é€šè¿‡ç›˜ç‚¹è¿‡è´¦ã€‚',403);
    try { return json(await movement(db,b),201); } catch(e) { return fail(e.message); }
  }
  if (path === '/reorder' && method === 'GET') {
    const weekdayName=new Intl.DateTimeFormat('en-US',{timeZone:'Asia/Kuala_Lumpur',weekday:'short'}).format(new Date());
    const weekday=({Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6,Sun:7})[weekdayName]||1;
    const sql=auth.role==='staff'?`SELECT i.id,i.sku,i.name,i.base_unit,i.purchase_unit,i.purchase_to_base,COALESCE(w.target_qty,i.target_stock) target_stock,i.min_stock,NULL last_unit_cost_cents,s.id supplier_id,s.name supplier_name,COALESCE(b.qty,0) current_stock,COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0) on_order,MAX(0,COALESCE(w.target_qty,i.target_stock)-COALESCE(b.qty,0)-(COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0))) suggested_qty,? weekday`:`SELECT i.id,i.sku,i.name,i.base_unit,i.purchase_unit,i.purchase_to_base,COALESCE(w.target_qty,i.target_stock) target_stock,i.min_stock,i.last_unit_cost_cents,s.id supplier_id,s.name supplier_name,COALESCE(b.qty,0) current_stock,COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0) on_order,MAX(0,COALESCE(w.target_qty,i.target_stock)-COALESCE(b.qty,0)-(COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0))) suggested_qty,? weekday
      FROM items i LEFT JOIN weekly_stock_targets w ON w.item_id=i.id AND w.weekday=? LEFT JOIN (SELECT item_id,SUM(quantity) qty FROM stock_balances GROUP BY item_id) b ON b.item_id=i.id LEFT JOIN (SELECT li.item_id,SUM(li.ordered_qty) ordered_qty,SUM(li.received_qty) received_qty FROM purchase_order_items li JOIN purchase_orders po ON po.id=li.purchase_order_id WHERE po.status IN ('draft','approved','ordered','part_received') GROUP BY li.item_id) p ON p.item_id=i.id LEFT JOIN suppliers s ON s.id=i.default_supplier_id WHERE i.is_active=1 AND COALESCE(w.target_qty,i.target_stock)>COALESCE(b.qty,0)+(COALESCE(p.ordered_qty,0)-COALESCE(p.received_qty,0)) ORDER BY s.name,i.name`; return json(await rows(db,sql,weekday,weekday));
  }

  if (path === '/purchase-orders' && method === 'GET') { const sql=auth.role==='staff'?`SELECT p.id,p.po_number,p.supplier_id,p.status,p.order_date,p.expected_date,NULL subtotal_cents,p.notes,p.created_by,p.created_at,p.updated_at,s.name supplier_name,(SELECT COUNT(*) FROM purchase_order_items li WHERE li.purchase_order_id=p.id) line_count FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id ORDER BY p.created_at DESC LIMIT 300`:`SELECT p.*,s.name supplier_name,(SELECT COUNT(*) FROM purchase_order_items li WHERE li.purchase_order_id=p.id) line_count FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id ORDER BY p.created_at DESC LIMIT 300`; return json(await rows(db,sql)); }
  if (path === '/purchase-orders/bulk-by-supplier' && method === 'POST') {
    const idem=s(b.idempotency_key), groups=Array.isArray(b.groups)?b.groups:[];
    if(!idem||!groups.length||groups.length>50)return fail('è¡¥è´§é‡‡è´­å¿…é¡»æä¾›é˜²é‡å¤ç¼–å·ï¼Œå¹¶åŒ…å« 1â€“50 å®¶ä¾›åº”å•†ã€‚');
    if(groups.some(g=>!Number.isSafeInteger(Number(g.supplier_id))||!Array.isArray(g.items)||!g.items.length))return fail('ä¾›åº”å•†æˆ–é‡‡è´­è´§å“åˆ†ç»„æ ¼å¼æ— æ•ˆã€‚');
    const supplierIds=new Set(),totalLines=groups.reduce((a,g)=>a+g.items.length,0);
    if(totalLines>200)return fail('ä¸€æ¬¡è¡¥è´§æœ€å¤šç”Ÿæˆ 200 æ¡é‡‡è´­æ˜Žç»†ï¼Œè¯·åˆ†æ‰¹å¤„ç†ã€‚');
    const prepared=[];
    for(const [gi,g] of groups.entries()){
      const supplierId=Number(g.supplier_id);
      if(supplierIds.has(supplierId))return fail(`ç¬¬ ${gi+1} ç»„ä¾›åº”å•†é‡å¤ã€‚`);
      supplierIds.add(supplierId);
      const supplier=await one(db,'SELECT id FROM suppliers WHERE id=? AND is_active=1',supplierId);
      if(!supplier)return fail(`ç¬¬ ${gi+1} ç»„ä¾›åº”å•†ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚`);
      const seenItems=new Set(),clean=[];
      for(const [li,x] of g.items.entries()){
        const item=await one(db,'SELECT id,base_unit,purchase_unit,purchase_to_base,last_unit_cost_cents,default_supplier_id FROM items WHERE id=? AND is_active=1',n(x.item_id));
        const purchaseQty=n(x.purchase_quantity,NaN),factor=n(item?.purchase_to_base,1),purchaseCost=auth.role==='staff'||x.purchase_unit_cost_cents==null?Math.round(n(item?.last_unit_cost_cents)*factor):Math.round(n(x.purchase_unit_cost_cents,NaN));
        if(!item||Number(item.default_supplier_id)!==supplierId)return fail(`ç¬¬ ${gi+1} å®¶ä¾›åº”å•†çš„è´§å“æœªè®¾ç½®è¯¥ä¾›åº”å•†ä¸ºé»˜è®¤ä¾›åº”å•†ï¼Œè¯·å…ˆä¿®æ­£è´§å“èµ„æ–™ã€‚`);
        if(seenItems.has(item.id)||!Number.isFinite(purchaseQty)||purchaseQty<=0||!Number.isFinite(factor)||factor<=0||!Number.isSafeInteger(purchaseCost)||purchaseCost<0)return fail(`ç¬¬ ${gi+1} å®¶ä¾›åº”å•†ç¬¬ ${li+1} é¡¹é‡‡è´­æ•°æ®æ— æ•ˆã€‚`);
        seenItems.add(item.id);
        clean.push({item_id:item.id,baseQty:roundStock(purchaseQty*factor),purchaseQty:roundStock(purchaseQty),factor,baseCost:Math.round(purchaseCost/factor),purchaseCost,purchaseUnit:item.purchase_unit||item.base_unit,lineTotal:Math.round(purchaseQty*purchaseCost)});
      }
      prepared.push({supplierId,idem:`${idem}:${supplierId}`,poNo:`PO-${todayKL().replaceAll('-','')}-${crypto.randomUUID().slice(0,5).toUpperCase()}`,clean,total:clean.reduce((a,x)=>a+x.lineTotal,0)});
    }
    const existing=[];
    for(const g of prepared)existing.push(await one(db,'SELECT id,po_number FROM purchase_orders WHERE idempotency_key=?',g.idem));
    if(existing.every(Boolean))return json({success:true,duplicate:true,purchase_orders:existing.map(x=>({id:x.id,po_number:x.po_number}))});
    if(existing.some(Boolean))return fail('æ£€æµ‹åˆ°ä¸å®Œæ•´çš„åŽ†å²è¡¥è´§ç”Ÿæˆè®°å½•ï¼Œè¯·å…ˆæ ¸å¯¹é‡‡è´­å•ï¼Œä¸ä¼šå†æ¬¡é‡å¤ç”Ÿæˆã€‚',409);
    const stmts=[];
    for(const g of prepared){
      stmts.push(db.prepare(`INSERT INTO purchase_orders(po_number,supplier_id,status,order_date,expected_date,subtotal_cents,notes,created_by,idempotency_key) VALUES(?,?,'draft',date('now','+8 hours'),?,?,?,?,?)`).bind(g.poNo,g.supplierId,s(b.expected_date)||null,g.total,'ç”±è¡¥è´§æ¸…å•è‡ªåŠ¨ç”Ÿæˆçš„å†…éƒ¨é‡‡è´­å•',actor(b),g.idem));
      for(const x of g.clean)stmts.push(db.prepare(`INSERT INTO purchase_order_items(purchase_order_id,item_id,ordered_qty,received_qty,unit_cost_cents,line_total_cents,ordered_purchase_qty,received_purchase_qty,purchase_unit,conversion_factor,purchase_unit_cost_cents) SELECT id,?,?,0,?,?,?,?,?,?,? FROM purchase_orders WHERE po_number=?`).bind(x.item_id,x.baseQty,x.baseCost,x.lineTotal,x.purchaseQty,0,x.purchaseUnit,x.factor,x.purchaseCost,g.poNo));
      stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,'bulk_reorder_create','purchase_order',(SELECT id FROM purchase_orders WHERE po_number=?),?)`).bind(actor(b),g.poNo,JSON.stringify({po_number:g.poNo,supplier_id:g.supplierId,line_count:g.clean.length,total_cents:g.total,idempotency_key:g.idem})));
    }
    try{await db.batch(stmts);const result=[];for(const g of prepared){const saved=await one(db,'SELECT id,po_number,subtotal_cents FROM purchase_orders WHERE idempotency_key=?',g.idem);result.push(saved);}return json({success:true,purchase_orders:result},201);}
    catch(e){const saved=[];for(const g of prepared)saved.push(await one(db,'SELECT id,po_number FROM purchase_orders WHERE idempotency_key=?',g.idem));if(saved.every(Boolean))return json({success:true,duplicate:true,purchase_orders:saved});throw e;}
  }
  if (path === '/purchase-orders' && method === 'POST') {
    const idem=s(b.idempotency_key);
    if(!idem)return fail('é‡‡è´­å•ç¼ºå°‘é˜²é‡å¤æäº¤ç¼–å·ï¼Œè¯·åˆ·æ–°é¡µé¢åŽé‡è¯•ã€‚');
    const duplicate=await one(db,'SELECT id,po_number FROM purchase_orders WHERE idempotency_key=?',idem);
    if(duplicate)return json({success:true,duplicate:true,id:duplicate.id,po_number:duplicate.po_number});
    if(!n(b.supplier_id)||!Array.isArray(b.items)||!b.items.length||b.items.length>500)return fail('è¯·é€‰æ‹©ä¾›åº”å•†å¹¶æ·»åŠ  1â€“500 é¡¹é‡‡è´­è´§å“ã€‚');
    const supplier=await one(db,'SELECT id FROM suppliers WHERE id=? AND is_active=1',n(b.supplier_id));
    if(!supplier)return fail('ä¾›åº”å•†ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const poNo=s(b.po_number)||`PO-${todayKL().replaceAll('-','')}-${crypto.randomUUID().slice(0,5).toUpperCase()}`;
    const clean=[];let total=0;
    for(const [i,x] of b.items.entries()){
      const item=await one(db,'SELECT id,base_unit,purchase_unit,purchase_to_base,last_unit_cost_cents FROM items WHERE id=? AND is_active=1',n(x.item_id));
      const purchaseQty=n(x.purchase_quantity ?? x.quantity,NaN);
      const factor=x.purchase_quantity!==undefined ? n(item?.purchase_to_base,1) : 1;
      const purchaseCost=auth.role==='staff' ? Math.round(n(item?.last_unit_cost_cents)*factor) : (x.purchase_unit_cost_cents!==undefined ? Math.round(n(x.purchase_unit_cost_cents,NaN)) : Math.round(n(x.unit_cost_cents,NaN)*factor));
      if(!item||!Number.isFinite(purchaseQty)||purchaseQty<=0||!Number.isFinite(factor)||factor<=0||!Number.isFinite(purchaseCost)||purchaseCost<0)return fail(`ç¬¬ ${i+1} é¡¹é‡‡è´­è´§å“ã€æ•°é‡ã€æ¢ç®—æ¯”ä¾‹æˆ–é‡‡è´­å•ä½æˆæœ¬æ— æ•ˆã€‚`);
      const baseQty=roundStock(purchaseQty*factor),baseCost=Math.round(purchaseCost/factor),lineTotal=Math.round(purchaseQty*purchaseCost);total+=lineTotal;
      clean.push({item_id:item.id,baseQty,purchaseQty,factor,baseCost,purchaseCost,purchaseUnit:x.purchase_quantity!==undefined?(item.purchase_unit||item.base_unit):item.base_unit,lineTotal});
    }
    const stmts=[db.prepare(`INSERT INTO purchase_orders(po_number,supplier_id,status,order_date,expected_date,subtotal_cents,notes,created_by,idempotency_key) VALUES(?,?,'draft',date('now','+8 hours'),?,?,?,?,?)`).bind(poNo,n(b.supplier_id),s(b.expected_date)||null,total,s(b.notes)||null,actor(b),idem)];
    for(const x of clean)stmts.push(db.prepare(`INSERT INTO purchase_order_items(purchase_order_id,item_id,ordered_qty,received_qty,unit_cost_cents,line_total_cents,ordered_purchase_qty,received_purchase_qty,purchase_unit,conversion_factor,purchase_unit_cost_cents) SELECT id,?,?,0,?,?,?,?,?,?,? FROM purchase_orders WHERE po_number=?`).bind(x.item_id,x.baseQty,x.baseCost,x.lineTotal,x.purchaseQty,0,x.purchaseUnit,x.factor,x.purchaseCost,poNo));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,'create','purchase_order',(SELECT id FROM purchase_orders WHERE po_number=?),?)`).bind(actor(b),poNo,JSON.stringify({poNo,total,line_count:clean.length,lines:clean})));
    try{const result=await db.batch(stmts);const id=result[0]?.meta?.last_row_id;return json({id,po_number:poNo,subtotal_cents:total},201);}catch(e){const saved=await one(db,'SELECT id,po_number FROM purchase_orders WHERE idempotency_key=?',idem);if(saved)return json({success:true,duplicate:true,id:saved.id,po_number:saved.po_number});throw e;}
  }
  const editPoMatch=path.match(/^\/purchase-orders\/(\d+)$/);
  if(editPoMatch && method==='PUT'){
    const id=Number(editPoMatch[1]);
    const po=await one(db,"SELECT id,po_number,status FROM purchase_orders WHERE id=?",id);
    if(!po)return fail('æ‰¾ä¸åˆ°é‡‡è´­å•ã€‚',404);
    if(po.status!=='draft')return fail('åªæœ‰å°šæœªæ”¶è´§çš„é‡‡è´­å•è‰ç¨¿å¯ä»¥ç¼–è¾‘ï¼›å·²æ”¶è´§æˆ–å·²å–æ¶ˆçš„å•æ®å¿…é¡»ä¿ç•™åŽ†å²ã€‚',409);
    const received=await one(db,'SELECT COUNT(*) n FROM purchase_receipts WHERE purchase_order_id=? AND status=\'posted\'',id);
    if(n(received?.n)>0)return fail('æ­¤é‡‡è´­å•å·²æœ‰æ­£å¼æ”¶è´§è®°å½•ï¼Œä¸èƒ½ç›´æŽ¥ç¼–è¾‘ã€‚',409);
    const supplierId=n(b.supplier_id),items=Array.isArray(b.items)?b.items:[];
    if(!supplierId||!items.length||items.length>500)return fail('è¯·é€‰æ‹©ä¾›åº”å•†ï¼Œå¹¶å¡«å†™ 1â€“500 é¡¹é‡‡è´­è´§å“ã€‚');
    if(!(await one(db,'SELECT id FROM suppliers WHERE id=? AND is_active=1',supplierId)))return fail('ä¾›åº”å•†ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const clean=[];let total=0;const seen=new Set();
    for(const [i,x] of items.entries()){
      const item=await one(db,'SELECT id,base_unit,purchase_unit,purchase_to_base FROM items WHERE id=? AND is_active=1',n(x.item_id));
      const purchaseQty=n(x.purchase_quantity,NaN),factor=n(item?.purchase_to_base,1),purchaseCost=Math.round(n(x.purchase_unit_cost_cents,NaN));
      if(!item||seen.has(item.id)||!Number.isFinite(purchaseQty)||purchaseQty<=0||!Number.isFinite(factor)||factor<=0||!Number.isSafeInteger(purchaseCost)||purchaseCost<0)return fail(`ç¬¬ ${i+1} é¡¹é‡‡è´­è´§å“ã€æ•°é‡ã€å•ä½æ¢ç®—æˆ–æˆæœ¬æ— æ•ˆï¼Œæˆ–è´§å“é‡å¤ã€‚`);
      seen.add(item.id);
      const baseQty=roundStock(purchaseQty*factor),baseCost=Math.round(purchaseCost/factor),lineTotal=Math.round(purchaseQty*purchaseCost);total+=lineTotal;
      clean.push({itemId:item.id,baseQty,purchaseQty,factor,baseCost,purchaseCost,purchaseUnit:item.purchase_unit||item.base_unit,lineTotal});
    }
    const stmts=[
      db.prepare("UPDATE purchase_orders SET supplier_id=?,expected_date=?,subtotal_cents=?,notes=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='draft'").bind(supplierId,s(b.expected_date)||null,total,s(b.notes)||null,id),
      db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'),
      db.prepare('DELETE FROM posting_assertions'),
      db.prepare('DELETE FROM purchase_order_items WHERE purchase_order_id=?').bind(id)
    ];
    for(const x of clean)stmts.push(db.prepare('INSERT INTO purchase_order_items(purchase_order_id,item_id,ordered_qty,received_qty,unit_cost_cents,line_total_cents,ordered_purchase_qty,received_purchase_qty,purchase_unit,conversion_factor,purchase_unit_cost_cents) VALUES(?,?,?,0,?,?,?,?,?,?,?)').bind(id,x.itemId,x.baseQty,x.baseCost,x.lineTotal,x.purchaseQty,0,x.purchaseUnit,x.factor,x.purchaseCost));
    stmts.push(db.prepare("INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,'edit_draft_purchase_order','purchase_order',?,?)").bind(actor(b),id,JSON.stringify({po_number:po.po_number,supplier_id:supplierId,line_count:clean.length,total_cents:total})));
    await db.batch(stmts);
    return json({success:true,id,po_number:po.po_number,subtotal_cents:total});
  }
  if (path.startsWith('/purchase-orders/') && path.endsWith('/lines') && method === 'GET') { const id=n(path.split('/')[2]); const sql=auth.role==='staff'?`SELECT li.id,li.purchase_order_id,li.item_id,li.ordered_qty,li.received_qty,li.ordered_purchase_qty,li.received_purchase_qty,li.purchase_unit,li.conversion_factor,NULL unit_cost_cents,NULL purchase_unit_cost_cents,NULL line_total_cents,i.name item_name,i.base_unit FROM purchase_order_items li JOIN items i ON i.id=li.item_id WHERE li.purchase_order_id=?`:`SELECT li.*,i.name item_name,i.base_unit FROM purchase_order_items li JOIN items i ON i.id=li.item_id WHERE li.purchase_order_id=?`; return json(await rows(db,sql,id)); }
  const cancelPoMatch=path.match(/^\/purchase-orders\/(\d+)\/cancel$/);
  if(cancelPoMatch && method==='POST'){const id=Number(cancelPoMatch[1]),po=await one(db,'SELECT id,po_number,status FROM purchase_orders WHERE id=?',id);if(!po)return fail('æ‰¾ä¸åˆ°é‡‡è´­å•ã€‚',404);if(po.status==='cancelled')return json({success:true,duplicate:true,po_number:po.po_number});if(!['draft','ordered','approved','part_received'].includes(po.status))return fail('è¯¥é‡‡è´­å•çŠ¶æ€ä¸èƒ½å–æ¶ˆã€‚',409);const stmts=[db.prepare(`UPDATE purchase_orders SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status IN ('draft','ordered','approved','part_received')`).bind(id),db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'),db.prepare('DELETE FROM posting_assertions'),db.prepare('INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)').bind(actor(b),'cancel_purchase_order','purchase_order',id,JSON.stringify({po_number:po.po_number,received_stock_retained:true}))];await db.batch(stmts);return json({success:true,po_number:po.po_number,message:'æœªæ”¶è´§éƒ¨åˆ†å·²å–æ¶ˆï¼›å·²ç»æ”¶è´§çš„åº“å­˜å’Œåº”ä»˜è´¦æ¬¾ä¿ç•™ã€‚'}); }
  if (path.startsWith('/purchase-orders/') && path.endsWith('/receive') && method === 'POST') return fail('æ—§ç‰ˆç›´æŽ¥æ”¶è´§æŽ¥å£å·²åœç”¨ï¼Œè¯·ä½¿ç”¨å¸¦æ”¶è´§å•å·åŠå¹‚ç­‰ä¿æŠ¤çš„ /api/receiptsã€‚',410);
  if (path === '/stock-counts/template' && method === 'GET') {
    const locationId=n(url.searchParams.get('location_id'));
    if(!locationId||!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',locationId)))return fail('è¯·é€‰æ‹©æœ‰æ•ˆç›˜ç‚¹ä»“åº“ã€‚');
    return json(await rows(db,`SELECT i.sku,i.name item_name,i.base_unit,COALESCE(b.quantity,0) system_qty,'' counted_qty FROM items i LEFT JOIN stock_balances b ON b.item_id=i.id AND b.location_id=? WHERE i.is_active=1 ORDER BY i.name`,locationId));
  }
  if (path === '/stock-counts' && method === 'GET') return json(await rows(db,`SELECT c.*,l.name location_name,(SELECT COUNT(*) FROM stock_count_items ci WHERE ci.stock_count_id=c.id) line_count FROM stock_counts c JOIN locations l ON l.id=c.location_id ORDER BY c.created_at DESC LIMIT 200`));
  if (path === '/stock-counts' && method === 'POST') {
    const countKey=s(b.idempotency_key);if(!countKey)return fail('ç›˜ç‚¹å•å¿…é¡»å¸¦é˜²é‡å¤ç¼–å·ã€‚');
    const prior=await one(db,'SELECT id,count_number FROM stock_counts WHERE idempotency_key=?',countKey);if(prior)return json({success:true,duplicate:true,id:prior.id,count_number:prior.count_number});
    if(!n(b.location_id)||!Array.isArray(b.lines)||!b.lines.length||b.lines.length>2000)return fail('ç›˜ç‚¹ä»“åº“å’Œ 1â€“2,000 è¡Œç›˜ç‚¹æ˜Žç»†å¿…å¡«ã€‚');
    if(!(await one(db,'SELECT id FROM locations WHERE id=? AND is_active=1',n(b.location_id))))return fail('ç›˜ç‚¹ä»“åº“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const no=`SC-${todayKL().replaceAll('-','')}-${crypto.randomUUID().slice(0,5).toUpperCase()}`;
    const clean=[];const seen=new Set();
    for(const [i,x] of b.lines.entries()){
      const itemId=n(x.item_id),counted=n(x.counted_qty,NaN);
      if(!itemId||!Number.isFinite(counted)||counted<0||seen.has(itemId))return fail(`ç¬¬ ${i+1} é¡¹ç›˜ç‚¹è´§å“æ— æ•ˆæˆ–é‡å¤ã€‚`);seen.add(itemId);
      if(!(await one(db,'SELECT id FROM items WHERE id=? AND is_active=1',itemId)))return fail(`ç¬¬ ${i+1} é¡¹è´§å“ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚`);
      const bal=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',itemId,n(b.location_id));
      const sys=n(bal?.quantity);clean.push({itemId,sys,counted:roundStock(counted)});
    }
    const stmts=[db.prepare(`INSERT INTO stock_counts(count_number,location_id,status,counted_by,notes,idempotency_key) VALUES(?,?,'draft',?,?,?)`).bind(no,n(b.location_id),actor(b),s(b.notes)||null,countKey)];
    for(const x of clean)stmts.push(db.prepare(`INSERT INTO stock_count_items(stock_count_id,item_id,system_qty,counted_qty,variance_qty) SELECT id,?,?,?,? FROM stock_counts WHERE count_number=?`).bind(x.itemId,x.sys,x.counted,roundStock(x.counted-x.sys),no));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor(b),'create','stock_count',JSON.stringify({count_number:no,location_id:n(b.location_id),line_count:clean.length})));
    try{const result=await db.batch(stmts);return json({id:result[0]?.meta?.last_row_id,count_number:no},201);}catch(e){const saved=await one(db,'SELECT id,count_number FROM stock_counts WHERE idempotency_key=?',countKey);if(saved)return json({success:true,duplicate:true,id:saved.id,count_number:saved.count_number});throw e;}
  }
  const cancelCountMatch=path.match(/^\/stock-counts\/(\d+)\/cancel$/);
  if(cancelCountMatch && method==='POST'){
    const id=Number(cancelCountMatch[1]),count=await one(db,'SELECT id,count_number,status FROM stock_counts WHERE id=?',id);
    if(!count)return fail('æ‰¾ä¸åˆ°ç›˜ç‚¹å•ã€‚',404);
    if(count.status==='cancelled')return json({success:true,duplicate:true,count_number:count.count_number});
    if(count.status!=='draft')return fail('åªæœ‰æœªè¿‡è´¦çš„ç›˜ç‚¹è‰ç¨¿å¯ä»¥å–æ¶ˆï¼›å·²è¿‡è´¦è®°å½•å¿…é¡»ä¿ç•™ã€‚',409);
    const stmts=[db.prepare("UPDATE stock_counts SET status='cancelled' WHERE id=? AND status='draft'").bind(id),db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'),db.prepare('DELETE FROM posting_assertions'),db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'cancel','stock_count',id,JSON.stringify({count_number:count.count_number}))];
    await db.batch(stmts);return json({success:true,count_number:count.count_number});
  }
  if (path.startsWith('/stock-counts/') && path.endsWith('/post') && method === 'POST') {
    const id=n(path.split('/')[2]), c=await one(db,"SELECT * FROM stock_counts WHERE id=? AND status='draft'",id);
    if(!c)return fail('æ‰¾ä¸åˆ°å¯è¿‡è´¦çš„ç›˜ç‚¹å•ã€‚');
    const lines=await rows(db,'SELECT * FROM stock_count_items WHERE stock_count_id=?',id),stmts=[];
    for(const x of lines){
      const current=await one(db,'SELECT quantity FROM stock_balances WHERE item_id=? AND location_id=?',x.item_id,c.location_id);
      const now=n(current?.quantity),variance=roundStock(x.counted_qty-now);
      if(Math.abs(now-n(x.system_qty))>0.000001)return fail(`ç›˜ç‚¹æœŸé—´åº“å­˜å·²å˜åŒ–ï¼ˆè´§å“ç¼–å· ${x.item_id}ï¼‰ï¼Œä¸ºé¿å…è¦†ç›–æ–°äº¤æ˜“ï¼Œè¯·å–æ¶ˆæœ¬å•å¹¶é‡æ–°ç›˜ç‚¹ã€‚`,409);
      if(Math.abs(variance)<0.0000005)continue;
      stmts.push(db.prepare('INSERT OR IGNORE INTO stock_balances(item_id,location_id,quantity) VALUES(?,?,0)').bind(x.item_id,c.location_id));
      stmts.push(db.prepare('UPDATE stock_balances SET quantity=quantity+?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND location_id=? AND ABS(quantity-?)<0.000001 AND quantity+?>=-0.0000001').bind(variance,x.item_id,c.location_id,n(x.system_qty),variance));
      stmts.push(db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'));
      stmts.push(db.prepare('DELETE FROM posting_assertions'));
      stmts.push(db.prepare(`INSERT INTO stock_movements(item_id,location_id,movement_type,quantity,reason,performed_by,reference_type,reference_id) VALUES(?,?,'adjustment',?,?,?,'stock_count',?)`).bind(x.item_id,c.location_id,variance,'ç›˜ç‚¹è°ƒæ•´',actor(b),id));
    }
    stmts.push(db.prepare("UPDATE stock_counts SET status='posted',counted_at=CURRENT_TIMESTAMP WHERE id=? AND status='draft'").bind(id));
    stmts.push(db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'));
    stmts.push(db.prepare('DELETE FROM posting_assertions'));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'post','stock_count',id,JSON.stringify({lines:lines.length})));
    await db.batch(stmts);return json({success:true,adjusted_lines:lines.filter(x=>Math.abs(n(x.variance_qty))>0.0000005).length});
  }
  if (path === '/recipes' && method === 'GET') return json(await rows(db,`SELECT r.*,COUNT(rl.id) ingredient_count FROM recipes r LEFT JOIN recipe_lines rl ON rl.recipe_id=r.id WHERE r.is_active=1 GROUP BY r.id ORDER BY r.name`));
  if (path.startsWith('/recipes/') && path.endsWith('/lines') && method === 'GET') {
    const id=n(path.split('/')[2]);return json(await rows(db,`SELECT rl.item_id,rl.quantity,i.sku,i.name item_name,i.base_unit FROM recipe_lines rl JOIN items i ON i.id=rl.item_id WHERE rl.recipe_id=? ORDER BY i.name`,id));
  }
  if (path === '/recipes' && method === 'POST') {
    if(!s(b.name)||!s(b.sku)||!Array.isArray(b.lines)||!b.lines.length)return fail('é”€å”®å•†å“åç§°ã€POS SKU å’Œè‡³å°‘ä¸€é¡¹åŽŸææ–™é…æ–¹å¿…å¡«ã€‚');
    const seen=new Set(),clean=[];
    for(const [i,x] of b.lines.entries()){const itemId=n(x.item_id),qty=n(x.quantity,NaN);if(!itemId||!Number.isFinite(qty)||qty<=0||roundStock(qty)<=0||seen.has(itemId))return fail(`ç¬¬ ${i+1} é¡¹é…æ–¹åŽŸææ–™æ— æ•ˆã€æ•°é‡å°äºŽç³»ç»Ÿç²¾åº¦æˆ–é‡å¤ã€‚`);seen.add(itemId);if(!(await one(db,'SELECT id FROM items WHERE id=? AND is_active=1',itemId)))return fail(`ç¬¬ ${i+1} é¡¹åŽŸææ–™ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚`);clean.push({itemId,qty:roundStock(qty)});}
    const price=Math.round(n(b.selling_price_cents));if(price<0)return fail('å”®ä»·ä¸èƒ½å°äºŽé›¶ã€‚');
    const sku=s(b.sku);
    const stmts=[db.prepare('INSERT INTO recipes(sku,name,selling_price_cents) VALUES(?,?,?)').bind(sku,s(b.name),price)];
    for(const x of clean)stmts.push(db.prepare('INSERT INTO recipe_lines(recipe_id,item_id,quantity) SELECT id,?,? FROM recipes WHERE sku=?').bind(x.itemId,x.qty,sku));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor(b),'create','recipe',JSON.stringify({sku,name:s(b.name),lines:clean})));
    const result=await db.batch(stmts);return json({id:result[0]?.meta?.last_row_id},201);
  }
  const recipeMatch=path.match(/^\/recipes\/(\d+)$/);
  if(method==='PUT'&&recipeMatch){
    const id=Number(recipeMatch[1]);if(!s(b.name)||!s(b.sku)||!Array.isArray(b.lines)||!b.lines.length)return fail('é”€å”®å•†å“åç§°ã€POS SKU å’Œé…æ–¹åŽŸææ–™å¿…å¡«ã€‚');
    const current=await one(db,'SELECT id FROM recipes WHERE id=?',id);if(!current)return fail('æ‰¾ä¸åˆ°é”€å”®å•†å“é…æ–¹ã€‚',404);
    const seen=new Set(),clean=[];for(const [i,x] of b.lines.entries()){const itemId=n(x.item_id),qty=n(x.quantity,NaN);if(!itemId||!Number.isFinite(qty)||qty<=0||roundStock(qty)<=0||seen.has(itemId))return fail(`ç¬¬ ${i+1} é¡¹é…æ–¹åŽŸææ–™æ— æ•ˆã€æ•°é‡å°äºŽç³»ç»Ÿç²¾åº¦æˆ–é‡å¤ã€‚`);seen.add(itemId);if(!(await one(db,'SELECT id FROM items WHERE id=? AND is_active=1',itemId)))return fail(`ç¬¬ ${i+1} é¡¹åŽŸææ–™ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚`);clean.push({itemId,qty:roundStock(qty)});}
    const stmts=[db.prepare('UPDATE recipes SET sku=?,name=?,selling_price_cents=?,is_active=1 WHERE id=?').bind(s(b.sku),s(b.name),Math.max(0,Math.round(n(b.selling_price_cents))),id),db.prepare('DELETE FROM recipe_lines WHERE recipe_id=?').bind(id)];
    for(const x of clean)stmts.push(db.prepare('INSERT INTO recipe_lines(recipe_id,item_id,quantity) VALUES(?,?,?)').bind(id,x.itemId,x.qty));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)`).bind(actor(b),'update','recipe',id,JSON.stringify({sku:s(b.sku),name:s(b.name),lines:clean})));
    await db.batch(stmts);return json({success:true});
  }
  if (path === '/sales/import' && method === 'POST') return fail('å•ç¬”é”€å”®å¯¼å…¥å·²åœç”¨ã€‚è¯·ä½¿ç”¨æ¯æ—¥é”€å”®ç»“å• CSV å¯¼å…¥ã€‚',410);
  if (path === '/expenses' && method === 'GET') return json(await rows(db,`SELECT e.*,s.name supplier_name,a.name account_name FROM expenses e LEFT JOIN suppliers s ON s.id=e.supplier_id LEFT JOIN finance_accounts a ON a.id=e.payment_account_id ORDER BY e.expense_date DESC,e.id DESC LIMIT 300`));
  if (path === '/expenses' && method === 'POST') {
    if(!s(b.category)||!s(b.description)||!Number.isSafeInteger(Math.round(n(b.amount_cents)))||n(b.amount_cents)<=0)return fail('æ”¯å‡ºç±»åˆ«ã€è¯´æ˜Žå’Œé‡‘é¢å¿…å¡«ã€‚');
    const amount=Math.round(n(b.amount_cents)),paid=b.status!=='unpaid',accountId=n(b.payment_account_id)||null,idem=s(b.idempotency_key);
    if(paid&&!accountId)return fail('å·²ä»˜æ¬¾æ”¯å‡ºå¿…é¡»é€‰æ‹©çŽ°é‡‘ã€é“¶è¡Œæˆ–ç”µå­é’±åŒ…è´¦æˆ·ï¼Œæ‰èƒ½ä¿è¯è´¦æˆ·ä½™é¢ä¸€è‡´ã€‚');
    if(!idem)return fail('æ”¯å‡ºè®°å½•ç¼ºå°‘é˜²é‡å¤æäº¤ç¼–å·ï¼Œè¯·åˆ·æ–°åŽé‡è¯•ã€‚');
    if(idem){const duplicate=await one(db,'SELECT id FROM expenses WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,id:duplicate.id});}
    if(paid&&accountId&&!(await one(db,'SELECT id FROM finance_accounts WHERE id=? AND is_active=1',accountId)))return fail('ä»˜æ¬¾è´¦æˆ·ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    const expenseDate=s(b.expense_date)||todayKL();if(!/^\d{4}-\d{2}-\d{2}$/.test(expenseDate))return fail('æ”¯å‡ºæ—¥æœŸæ ¼å¼å¿…é¡»ä¸º YYYY-MM-DDã€‚');
    const stmts=[db.prepare('INSERT INTO expenses(expense_date,category,description,amount_cents,supplier_id,payment_account_id,status,reference_no,created_by,idempotency_key) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(expenseDate,s(b.category),s(b.description),amount,n(b.supplier_id)||null,accountId,paid?'paid':'unpaid',s(b.reference_no)||null,auth.display_name,idem||null)];
    if(paid&&accountId)stmts.push(db.prepare(`INSERT INTO finance_transactions(account_id,transaction_date,direction,amount_cents,category,description,reference_no,idempotency_key) VALUES(?,?,'out',?,?,?,?,?)`).bind(accountId,expenseDate,amount,s(b.category),s(b.description),s(b.reference_no)||null,idem?`EXP:${idem}`:null));
    stmts.push(db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,details_json) VALUES(?,?,?,?)`).bind(actor(b),'create_expense','expense',JSON.stringify({expense_date:expenseDate,amount_cents:amount,paid,account_id:accountId})));
    try{const result=await db.batch(stmts);return json({id:result[0]?.meta?.last_row_id},201);}catch(e){if(idem){const duplicate=await one(db,'SELECT id FROM expenses WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,id:duplicate.id});}throw e;}
  }
  if (path === '/accounts' && method === 'GET') return json(await rows(db,`SELECT a.*,a.opening_balance_cents+COALESCE(SUM(CASE WHEN t.direction='in' THEN t.amount_cents ELSE -t.amount_cents END),0) balance_cents FROM finance_accounts a LEFT JOIN finance_transactions t ON t.account_id=a.id WHERE a.is_active=1 GROUP BY a.id ORDER BY a.name`));
  if (path === '/accounts' && method === 'POST') {
    const name=s(b.name),type=s(b.account_type)||'bank',opening=Number(b.opening_balance_cents??0);
    if(!name||name.length>100||!['cash','bank','ewallet','other'].includes(type)||!Number.isSafeInteger(opening))return fail('è´¦æˆ·åç§°ã€è´¦æˆ·ç±»åž‹æˆ–æœŸåˆä½™é¢æ— æ•ˆã€‚');
    const stmts=[db.prepare('INSERT INTO finance_accounts(name,account_type,opening_balance_cents) VALUES(?,?,?)').bind(name,type,opening),db.prepare(`INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) SELECT ?,'create','finance_account',id,? FROM finance_accounts WHERE name=?`).bind(actor(b),JSON.stringify({name,account_type:type,opening_balance_cents:opening}),name)];
    const r=await db.batch(stmts);return json({id:r[0]?.meta?.last_row_id},201);
  }
  if (path === '/finance/transactions' && method === 'GET') return json(await rows(db,`SELECT t.*,a.name account_name FROM finance_transactions t JOIN finance_accounts a ON a.id=t.account_id ORDER BY t.transaction_date DESC,t.id DESC LIMIT 500`));
  if (path.startsWith('/finance/transactions/') && path.endsWith('/reconcile') && method === 'POST') {
    const id=n(path.split('/')[3]),current=await one(db,'SELECT id,reconciled FROM finance_transactions WHERE id=?',id);
    if(!current)return fail('æ‰¾ä¸åˆ°è¿™ç¬”è´¦æˆ·äº¤æ˜“ã€‚',404);
    if(current.reconciled)return json({success:true,duplicate:true});
    try{await db.batch([db.prepare('UPDATE finance_transactions SET reconciled=1 WHERE id=? AND reconciled=0').bind(id),db.prepare('INSERT INTO posting_assertions(ok) VALUES(changes())'),db.prepare('DELETE FROM posting_assertions'),db.prepare('INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)').bind(actor(b),'reconcile','finance_transaction',id,'{}')]);return json({success:true});}
    catch(e){const after=await one(db,'SELECT reconciled FROM finance_transactions WHERE id=?',id);if(after?.reconciled)return json({success:true,duplicate:true});throw e;}
  }
  if (path === '/finance/transactions' && method === 'POST') {
    const accountId=n(b.account_id),amount=Math.round(n(b.amount_cents)),idem=s(b.idempotency_key),txDate=s(b.transaction_date)||todayKL();
    if(!idem)return fail('è´¦æˆ·äº¤æ˜“ç¼ºå°‘é˜²é‡å¤æäº¤ç¼–å·ï¼Œè¯·åˆ·æ–°åŽé‡è¯•ã€‚');
    if(!accountId||!['in','out'].includes(b.direction)||!Number.isSafeInteger(amount)||amount<=0||!/^\d{4}-\d{2}-\d{2}$/.test(txDate))return fail('è´¦æˆ·ã€æ”¶æ”¯æ–¹å‘ã€æ—¥æœŸå’Œé‡‘é¢å¿…å¡«ä¸”æœ‰æ•ˆã€‚');
    if(idem){const duplicate=await one(db,'SELECT id FROM finance_transactions WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,id:duplicate.id});}
    if(!(await one(db,'SELECT id FROM finance_accounts WHERE id=? AND is_active=1',accountId)))return fail('è´¦æˆ·ä¸å­˜åœ¨æˆ–å·²åœç”¨ã€‚');
    try{const stmts=[db.prepare('INSERT INTO finance_transactions(account_id,transaction_date,direction,amount_cents,category,description,reference_no,idempotency_key) VALUES(?,?,?,?,?,?,?,?)').bind(accountId,txDate,b.direction,amount,s(b.category)||'å…¶ä»–',s(b.description)||null,s(b.reference_no)||null,idem||null)];stmts.push(db.prepare('INSERT INTO audit_logs(actor,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?)').bind(actor(b),'create','finance_transaction',null,JSON.stringify({account_id:accountId,direction:b.direction,amount_cents:amount,reference_no:s(b.reference_no)})));const result=await db.batch(stmts);return json({id:result[0]?.meta?.last_row_id},201);}catch(e){if(idem){const duplicate=await one(db,'SELECT id FROM finance_transactions WHERE idempotency_key=?',idem);if(duplicate)return json({success:true,duplicate:true,id:duplicate.id});}throw e;}
  }
  if (path === '/reports/summary' && method === 'GET') { const [purchases,expenses,waste,sales]=await Promise.all([one(db,"SELECT COALESCE(SUM(subtotal_cents),0) cents FROM purchase_orders WHERE status<>'cancelled' AND order_date BETWEEN date('now','+8 hours','start of month') AND date('now','+8 hours')"),one(db,"SELECT COALESCE(SUM(amount_cents),0) cents FROM expenses WHERE expense_date BETWEEN date('now','+8 hours','start of month') AND date('now','+8 hours')"),one(db,"SELECT COUNT(*) n FROM stock_movements WHERE movement_type='waste' AND date(created_at,'+8 hours')>=date('now','+8 hours','start of month')"),one(db,"SELECT COUNT(*) n,COALESCE(SUM(total_sales_cents),0) cents FROM daily_sales_batches WHERE status='posted' AND sale_date>=date('now','+8 hours','start of month')")]);return json({purchase_cents:purchases.cents,expense_cents:expenses.cents,waste_count:waste.n,sales_count:sales.n,sales_cents:sales.cents}); }
  if (path === '/audit' && method === 'GET') return json(await rows(db,'SELECT * FROM audit_logs ORDER BY id DESC LIMIT 300'));
  return fail('æ‰¾ä¸åˆ°æ­¤ APIã€‚',404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let response;
    if (url.pathname.startsWith('/api/')) {
      if (!env.DB) response = fail('D1 æ•°æ®åº“å°šæœªç»‘å®šã€‚',503);
      else {
        try { response = await api(request,env); }
        catch(e) {
          console.error('ERP API error:', e);
          const message=String(e?.message||'');
          if (/no such table|no such column|has no column named/i.test(message)) response=fail('æ•°æ®åº“å°šæœªå®Œæˆå¯¹åº”å‡çº§ï¼Œæˆ–çº¿ä¸Šç»“æž„ä¸Žé¡¹ç›®ä¸ä¸€è‡´ã€‚è¯·å…ˆæ ¸å¯¹è¿ç§»è®°å½•ï¼Œä¸è¦é‡å¤æ‰§è¡Œæ—§è¿ç§»ã€‚',503);
          else if (/UNIQUE constraint failed/i.test(message)) response=fail('è®°å½•é‡å¤ï¼šè¯¥ç¼–å·æˆ– SKU å·²å­˜åœ¨ï¼Œè¯·åˆ·æ–°åŽæ£€æŸ¥åŽŸå•ã€‚',409);
          else if (/åº“å­˜ä¸èƒ½ä¸ºè´Ÿæ•°|CHECK constraint failed|FOREIGN KEY constraint failed/i.test(message)) response=fail('ä¸šåŠ¡æ ¡éªŒæœªé€šè¿‡ï¼šè¯·æ£€æŸ¥åº“å­˜æ•°é‡ã€å…³è”è´§å“å’Œå•æ®çŠ¶æ€ã€‚',409);
          else response=fail('æœåŠ¡å™¨å¤„ç†å¤±è´¥ï¼Œè¯·æ£€æŸ¥ Worker æ—¥å¿—ã€‚',500);
        }
      }
    } else {
      try { response = await env.ASSETS.fetch(request); }
      catch(e) { console.error('ERP asset error:',e); response=new Response('Application assets unavailable',{status:503}); }
    }
    const h=new Headers(response.headers);
    h.set('X-Content-Type-Options','nosniff');
    h.set('Referrer-Policy','same-origin');
    h.set('X-Frame-Options','DENY');
    h.set('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    h.set('Content-Security-Policy',"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers:h});
  }
};
