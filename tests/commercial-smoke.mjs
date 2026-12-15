import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleProductionRoute } from '../src/production.js';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationFiles = fs.readdirSync(path.join(root,'migrations')).filter(file=>file.endsWith('.sql')).sort();
const sqlite = new DatabaseSync(':memory:'); sqlite.exec('PRAGMA foreign_keys=ON');
for (const file of migrationFiles) sqlite.exec(fs.readFileSync(path.join(root,'migrations',file),'utf8'));
class Stmt {
  constructor(sql){this.sql=sql;this.args=[]}
  bind(...args){this.args=args;return this}
  async all(){return {results:sqlite.prepare(this.sql).all(...this.args)}}
  async first(){return sqlite.prepare(this.sql).get(...this.args)||null}
  async run(){const r=sqlite.prepare(this.sql).run(...this.args);return {meta:{last_row_id:Number(r.lastInsertRowid||0),changes:Number(r.changes||0)}}}
}
const db={prepare(sql){return new Stmt(sql)},async batch(stmts){sqlite.exec('BEGIN');try{const out=[];for(const st of stmts){const r=sqlite.prepare(st.sql).run(...st.args);out.push({meta:{last_row_id:Number(r.lastInsertRowid||0),changes:Number(r.changes||0)}})}sqlite.exec('COMMIT');return out}catch(e){sqlite.exec('ROLLBACK');throw e}}};
const owner={id:1,display_name:'Owner',username:'owner',role:'owner'};
const manager={id:2,display_name:'Manager',username:'manager',role:'manager'};
// Seed users, supplier, items, stock and opening movement
sqlite.prepare("INSERT INTO app_users(username,display_name,password_salt,password_hash,role) VALUES('owner','Owner','s','h','owner')").run();
sqlite.prepare("INSERT INTO app_users(username,display_name,password_salt,password_hash,role) VALUES('manager','Manager','s','h','manager')").run();
sqlite.prepare("INSERT INTO app_user_positions(user_id,position_id) SELECT 1,id FROM app_positions WHERE code='owner'").run();
sqlite.prepare("INSERT INTO app_user_positions(user_id,position_id) SELECT 2,id FROM app_positions WHERE code='manager'").run();
sqlite.prepare("INSERT INTO suppliers(name,payment_terms) VALUES('Farm Supplier','月结 30 天')").run();
sqlite.prepare("INSERT INTO items(sku,name,base_unit,purchase_unit,purchase_to_base,last_unit_cost_cents) VALUES('RICE','Rice','kg','bag',10,2000)").run();
sqlite.prepare("INSERT INTO items(sku,name,base_unit,purchase_unit,purchase_to_base,last_unit_cost_cents) VALUES('CHICKEN','Chicken leg','pcs','carton',12,500)").run();
sqlite.prepare("INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(1,1,20)").run();
sqlite.prepare("INSERT INTO stock_balances(item_id,location_id,quantity) VALUES(2,1,10)").run();
sqlite.prepare("INSERT INTO stock_movements(item_id,location_id,movement_type,quantity) VALUES(1,1,'opening',20)").run();
sqlite.prepare("INSERT INTO stock_movements(item_id,location_id,movement_type,quantity) VALUES(2,1,'opening',10)").run();
sqlite.prepare("INSERT INTO recipes(sku,name,selling_price_cents) VALUES('F001','Fried Chicken Rice',1290)").run();
sqlite.prepare("INSERT INTO recipe_lines(recipe_id,item_id,quantity) VALUES(1,1,0.15)").run();
sqlite.prepare("INSERT INTO recipe_lines(recipe_id,item_id,quantity) VALUES(1,2,1)").run();
let r=await handleProductionRoute({db,method:'POST',path:'/sales/closeouts/import',auth:manager,body:{source:'POS-A',sale_date:'2026-12-14',location_id:1,file_name:'sales.csv',lines:[{pos_sku:'F001',quantity:4,total_cents:5160}]}});
let body=await r.json();if(r.status!==201)throw new Error('sales import failed '+r.status+' '+JSON.stringify(body));
const batchId=body.batch_id;
let bal=sqlite.prepare('SELECT item_id,quantity FROM stock_balances ORDER BY item_id').all();
if(Math.abs(bal[0].quantity-19.4)>1e-6 || bal[1].quantity!==6)throw new Error('sales consumption balance mismatch '+JSON.stringify(bal));
let duplicate=await handleProductionRoute({db,method:'POST',path:'/sales/closeouts/import',auth:manager,body:{source:'POS-A',sale_date:'2026-12-14',location_id:1,lines:[{pos_sku:'F001',quantity:4,total_cents:5160}]}});
const dup=await duplicate.json();if(!dup.duplicate)throw new Error('sales duplicate check failed '+JSON.stringify(dup));
let reverse=await handleProductionRoute({db,method:'POST',path:`/sales/batches/${batchId}/reverse`,auth:manager,body:{reason:'Correction test file',idempotency_key:'idem-sales-reversal'}});
if(reverse.status!==200)throw new Error('sales reversal failed '+JSON.stringify(await reverse.json()));
bal=sqlite.prepare('SELECT item_id,quantity FROM stock_balances ORDER BY item_id').all();if(bal[0].quantity!==20||bal[1].quantity!==10)throw new Error('sales reversal did not restore balances '+JSON.stringify(bal));
let reverseDup=await handleProductionRoute({db,method:'POST',path:`/sales/batches/${batchId}/reverse`,auth:manager,body:{reason:'Correction test file',idempotency_key:'idem-sales-reversal'}});if(!(await reverseDup.json()).duplicate)throw new Error('sales reversal idempotency failed');
// Add an order for 2 cartons = 24 pcs, receive 1 carton (12 pcs), price 60 RM/carton
sqlite.prepare("INSERT INTO purchase_orders(po_number,supplier_id,status,subtotal_cents) VALUES('PO-TEST',1,'draft',12000)").run();
sqlite.prepare("INSERT INTO purchase_order_items(purchase_order_id,item_id,ordered_qty,received_qty,unit_cost_cents,line_total_cents,ordered_purchase_qty,received_purchase_qty,purchase_unit,conversion_factor,purchase_unit_cost_cents) VALUES(1,2,24,0,500,12000,2,0,'carton',12,6000)").run();
r=await handleProductionRoute({db,method:'POST',path:'/receipts',auth:manager,body:{purchase_order_id:1,location_id:1,receipt_no:'GRN-TEST',idempotency_key:'idem-receipt-1',receipt_date:'2026-12-14',lines:[{purchase_order_item_id:1,purchase_quantity:1,purchase_unit_cost_cents:6000}]}});
body=await r.json();if(r.status!==201)throw new Error('receipt failed '+r.status+' '+JSON.stringify(body));
bal=sqlite.prepare('SELECT quantity FROM stock_balances WHERE item_id=2 AND location_id=1').get().quantity;if(bal!==22)throw new Error('receipt conversion mismatch '+bal);
const po=sqlite.prepare('SELECT received_qty,received_purchase_qty,status FROM purchase_order_items JOIN purchase_orders ON purchase_orders.id=purchase_order_id WHERE purchase_order_items.id=1').get();if(po.received_qty!==12||po.received_purchase_qty!==1||po.status!=='part_received')throw new Error('PO receipt state mismatch '+JSON.stringify(po));
const apInv=sqlite.prepare("SELECT amount_cents,entry_type FROM ap_entries WHERE source_type='purchase_receipt'").get();if(apInv.amount_cents!==6000||apInv.entry_type!=='invoice')throw new Error('AP receipt invoice wrong '+JSON.stringify(apInv));
// Return 2 pcs; stock and AP credit note must be reversed
// A return must be tied to this exact source receipt and cannot exceed its received qty.
const badReturn=await handleProductionRoute({db,method:'POST',path:'/supplier-returns',auth:manager,body:{purchase_order_id:1,location_id:1,return_no:'RTN-TOO-MUCH',idempotency_key:'idem-return-too-much',reason:'Over return test',return_date:'2026-12-14',lines:[{purchase_receipt_line_id:sqlite.prepare('SELECT id FROM purchase_receipt_lines ORDER BY id DESC').get().id,quantity:13}]}});
if(badReturn.status!==400)throw new Error('over-return must be rejected, got '+badReturn.status);
const wrongWarehouse=await handleProductionRoute({db,method:'POST',path:'/supplier-returns',auth:manager,body:{purchase_order_id:1,location_id:2,return_no:'RTN-WRONG-WH',idempotency_key:'idem-return-wrong-wh',reason:'Wrong warehouse test',return_date:'2026-12-14',lines:[{purchase_receipt_line_id:sqlite.prepare('SELECT id FROM purchase_receipt_lines ORDER BY id DESC').get().id,quantity:1}]}});
if(wrongWarehouse.status!==400)throw new Error('wrong-warehouse return must be rejected, got '+wrongWarehouse.status);
const receiptLineId=sqlite.prepare('SELECT id FROM purchase_receipt_lines ORDER BY id DESC').get().id;
r=await handleProductionRoute({db,method:'POST',path:'/supplier-returns',auth:manager,body:{purchase_order_id:1,location_id:1,return_no:'RTN-TEST',idempotency_key:'idem-return-1',reason:'Damaged goods',return_date:'2026-12-14',lines:[{purchase_receipt_line_id:receiptLineId,quantity:2}]}});
body=await r.json();if(r.status!==201)throw new Error('supplier return failed '+r.status+' '+JSON.stringify(body));
bal=sqlite.prepare('SELECT quantity FROM stock_balances WHERE item_id=2 AND location_id=1').get().quantity;if(bal!==20)throw new Error('return stock wrong '+bal);
const apCredit=sqlite.prepare("SELECT amount_cents FROM ap_entries WHERE entry_type='credit_note'").get();if(apCredit.amount_cents!==1000)throw new Error('AP credit wrong '+JSON.stringify(apCredit));
// payment should be capped at invoice less credit note = 5000
sqlite.prepare("INSERT INTO finance_accounts(name,account_type) VALUES('Test Bank','bank')").run();
r=await handleProductionRoute({db,method:'POST',path:'/ap/payments',auth:owner,body:{supplier_id:1,amount_cents:5000,account_id:4,idempotency_key:'idem-pay-1',payment_date:'2026-12-14'}});
body=await r.json();if(r.status!==201)throw new Error('payment failed '+r.status+' '+JSON.stringify(body));
const txCount=sqlite.prepare("SELECT COUNT(*) n FROM finance_transactions WHERE idempotency_key='AP:idem-pay-1'").get().n;if(txCount!==1)throw new Error('AP linked bank transaction not written once '+txCount);
const duplicatePay=await handleProductionRoute({db,method:'POST',path:'/ap/payments',auth:owner,body:{supplier_id:1,amount_cents:5000,account_id:4,idempotency_key:'idem-pay-1',payment_date:'2026-12-14'}});if(!(await duplicatePay.json()).duplicate)throw new Error('AP payment duplicate handling failed');
const summary=await handleProductionRoute({db,method:'GET',path:'/ap/summary',auth:manager,body:{}});
const sum=await summary.json();if(sum[0].balance_cents!==0)throw new Error('AP balance not zero '+JSON.stringify(sum));
// Weekday targets
r=await handleProductionRoute({db,method:'POST',path:'/weekly-targets',auth:manager,body:{targets:[{item_id:1,weekday:1,target_qty:30}]}});
if(r.status!==200)throw new Error('weekly target write failed');
const wt=await handleProductionRoute({db,method:'GET',path:'/weekly-targets',auth:manager,body:{}});if((await wt.json()).length!==1)throw new Error('weekly target read failed');
sqlite.prepare("INSERT INTO locations(name,location_type) VALUES('Second Store','warehouse')").run();
r=await handleProductionRoute({db,method:'POST',path:'/transfers',auth:manager,body:{from_location_id:1,to_location_id:2,idempotency_key:'idem-transfer-1',lines:[{item_id:1,quantity:2}]}});if(r.status!==201)throw new Error('transfer failed '+JSON.stringify(await r.json()));
const transferDup=await handleProductionRoute({db,method:'POST',path:'/transfers',auth:manager,body:{from_location_id:1,to_location_id:2,idempotency_key:'idem-transfer-1',lines:[{item_id:1,quantity:2}]}});if(!(await transferDup.json()).duplicate)throw new Error('transfer duplicate failed');
const locBal=sqlite.prepare('SELECT quantity FROM stock_balances WHERE item_id=1 AND location_id=1').get().quantity,loc2Bal=sqlite.prepare('SELECT quantity FROM stock_balances WHERE item_id=1 AND location_id=2').get().quantity;if(locBal!==18||loc2Bal!==2)throw new Error('transfer balances incorrect '+locBal+'/'+loc2Bal);

// Internal generated purchase orders are grouped per supplier, saved as draft (not sent), and idempotent.
sqlite.prepare("INSERT INTO suppliers(name,payment_terms) VALUES('Produce Supplier','月结 15 天')").run();
sqlite.prepare('UPDATE items SET default_supplier_id=1 WHERE id=1').run();
sqlite.prepare('UPDATE items SET default_supplier_id=2 WHERE id=2').run();
const sessionToken='smoke-session-token';
const tokenHash=createHash('sha256').update(sessionToken).digest('hex');
sqlite.prepare("INSERT INTO app_sessions(user_id,token_hash,expires_at) VALUES(2,?,'2099-01-01 00:00:00')").run(tokenHash);
const createBulkRequest=()=>new Request('https://erp.test/api/purchase-orders/bulk-by-supplier',{method:'POST',headers:{'content-type':'application/json','cookie':`erp_session=${sessionToken}`,'origin':'https://erp.test'},body:JSON.stringify({idempotency_key:'bulk-order-smoke-1',groups:[{supplier_id:1,items:[{item_id:1,purchase_quantity:2,purchase_unit_cost_cents:2000}]},{supplier_id:2,items:[{item_id:2,purchase_quantity:3,purchase_unit_cost_cents:6000}]}]})});
const d1={prepare:(sql)=>db.prepare(sql),batch:(stmts)=>db.batch(stmts)};
const generatedResponse=await worker.fetch(createBulkRequest(),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
const generatedBody=await generatedResponse.json();
if(generatedResponse.status!==201||generatedBody.purchase_orders?.length!==2)throw new Error('bulk PO generation did not create exactly one order per supplier '+JSON.stringify(generatedBody));
const generatedRows=sqlite.prepare("SELECT supplier_id,status FROM purchase_orders WHERE idempotency_key LIKE 'bulk-order-smoke-1:%' ORDER BY supplier_id").all();
if(generatedRows.length!==2||generatedRows.some(x=>x.status!=='draft'))throw new Error('generated POs must be saved as internal draft/not-sent orders '+JSON.stringify(generatedRows));
const duplicateResponse=await worker.fetch(createBulkRequest(),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
if(!(await duplicateResponse.json()).duplicate)throw new Error('bulk PO generation idempotency failed');

// A generated PO is an internal record only; the manager can edit its draft before receipts exist.
const editablePoId=generatedBody.purchase_orders[0].id;
const updateDraftRequest=()=>new Request(`https://erp.test/api/purchase-orders/${editablePoId}`,{method:'PUT',headers:{'content-type':'application/json','cookie':`erp_session=${sessionToken}`,'origin':'https://erp.test'},body:JSON.stringify({supplier_id:1,expected_date:'2026-12-18',notes:'draft edited',items:[{item_id:1,purchase_quantity:4,purchase_unit_cost_cents:2500}]})});
const updateDraftResponse=await worker.fetch(updateDraftRequest(),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
if(updateDraftResponse.status!==200)throw new Error('draft PO editing failed '+JSON.stringify(await updateDraftResponse.json()));
const editedPo=sqlite.prepare('SELECT status,subtotal_cents,expected_date,notes FROM purchase_orders WHERE id=?').get(editablePoId);
const editedLine=sqlite.prepare('SELECT ordered_purchase_qty,ordered_qty,purchase_unit_cost_cents FROM purchase_order_items WHERE purchase_order_id=?').get(editablePoId);
if(editedPo.status!=='draft'||editedPo.subtotal_cents!==10000||editedPo.expected_date!=='2026-12-18'||editedLine.ordered_purchase_qty!==4||editedLine.ordered_qty!==40||editedLine.purchase_unit_cost_cents!==2500)throw new Error('draft PO edit values incorrect '+JSON.stringify({editedPo,editedLine}));
const lockedEdit=await worker.fetch(new Request('https://erp.test/api/purchase-orders/1',{method:'PUT',headers:{'content-type':'application/json','cookie':`erp_session=${sessionToken}`,'origin':'https://erp.test'},body:JSON.stringify({supplier_id:1,items:[{item_id:1,purchase_quantity:2,purchase_unit_cost_cents:1000}]})}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
if(lockedEdit.status!==409)throw new Error('received PO should not be editable '+lockedEdit.status);

// A draft stock count can be cancelled without changing stock; posted counts remain immutable.
const countCreate=await worker.fetch(new Request('https://erp.test/api/stock-counts',{method:'POST',headers:{'content-type':'application/json','cookie':`erp_session=${sessionToken}`,'origin':'https://erp.test'},body:JSON.stringify({location_id:1,notes:'cancel count test',idempotency_key:'count-draft-cancel-test',lines:[{item_id:1,counted_qty:18}]})}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
if(countCreate.status!==201)throw new Error('manager should create a count draft '+JSON.stringify(await countCreate.json()));
const countData=await countCreate.json();
const countCancel=await worker.fetch(new Request(`https://erp.test/api/stock-counts/${countData.id}/cancel`,{method:'POST',headers:{'content-type':'application/json','cookie':`erp_session=${sessionToken}`,'origin':'https://erp.test'},body:'{}'}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
if(countCancel.status!==200||sqlite.prepare('SELECT status FROM stock_counts WHERE id=?').get(countData.id).status!=='cancelled')throw new Error('stock count draft cancellation failed');
if(sqlite.prepare('SELECT quantity FROM stock_balances WHERE item_id=1 AND location_id=1').get().quantity!==18)throw new Error('cancelling count draft must not change stock');

// Staff can record a purchase order without seeing or writing cost; server uses the latest stored item cost.
sqlite.prepare("INSERT INTO app_users(username,display_name,password_salt,password_hash,role) VALUES('staff1','Staff','s','h','staff')").run();
sqlite.prepare("INSERT INTO app_user_positions(user_id,position_id) SELECT 3,id FROM app_positions WHERE code='cashier'").run();
sqlite.prepare("INSERT OR IGNORE INTO app_position_permissions(position_id,permission_code) SELECT id,'purchasing.create' FROM app_positions WHERE code='cashier'").run();
sqlite.prepare("INSERT OR IGNORE INTO app_position_permissions(position_id,permission_code) SELECT id,'purchasing.view' FROM app_positions WHERE code='cashier'").run();
sqlite.prepare("INSERT OR IGNORE INTO app_position_permissions(position_id,permission_code) SELECT id,'receiving.create' FROM app_positions WHERE code='cashier'").run();
sqlite.prepare("INSERT OR IGNORE INTO app_position_permissions(position_id,permission_code) SELECT id,'receiving.view' FROM app_positions WHERE code='cashier'").run();
const staffToken='staff-smoke-session';const staffTokenHash=createHash('sha256').update(staffToken).digest('hex');
sqlite.prepare("INSERT INTO app_sessions(user_id,token_hash,expires_at) VALUES(3,?,'2099-01-01 00:00:00')").run(staffTokenHash);
const staffPoResponse=await worker.fetch(new Request('https://erp.test/api/purchase-orders',{method:'POST',headers:{'content-type':'application/json','cookie':`erp_session=${staffToken}`,'origin':'https://erp.test'},body:JSON.stringify({supplier_id:1,idempotency_key:'staff-po-no-cost',items:[{item_id:1,purchase_quantity:1}]})}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
if(staffPoResponse.status!==201)throw new Error('staff purchase order should use server-side last cost '+JSON.stringify(await staffPoResponse.json()));
const staffPo=sqlite.prepare("SELECT id FROM purchase_orders WHERE idempotency_key='staff-po-no-cost'").get();
const staffPoLine=sqlite.prepare('SELECT purchase_unit_cost_cents,unit_cost_cents FROM purchase_order_items WHERE purchase_order_id=?').get(staffPo.id);
if(staffPoLine.purchase_unit_cost_cents!==20000||staffPoLine.unit_cost_cents!==2000)throw new Error('staff PO did not use server-side saved item cost '+JSON.stringify(staffPoLine));
const staffLinesResponse=await worker.fetch(new Request(`https://erp.test/api/purchase-orders/${staffPo.id}/lines`,{headers:{'cookie':`erp_session=${staffToken}`}}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
const staffLinePayload=await staffLinesResponse.json();if(staffLinePayload[0]?.purchase_unit_cost_cents!==null||staffLinePayload[0]?.unit_cost_cents!==null||staffLinePayload[0]?.line_total_cents!==null)throw new Error('staff API exposed purchase cost or line total');

// Staff cannot override cost by tampering with bulk PO or receipt API payloads.
const staffBulkResponse=await worker.fetch(new Request('https://erp.test/api/purchase-orders/bulk-by-supplier',{method:'POST',headers:{'content-type':'application/json','cookie':`erp_session=${staffToken}`,'origin':'https://erp.test'},body:JSON.stringify({idempotency_key:'staff-bulk-no-cost-tamper',groups:[{supplier_id:1,items:[{item_id:1,purchase_quantity:1,purchase_unit_cost_cents:1}]}]})}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
const staffBulkBody=await staffBulkResponse.json();if(staffBulkResponse.status!==201)throw new Error('staff bulk PO creation failed '+JSON.stringify(staffBulkBody));
const staffBulkPoId=staffBulkBody.purchase_orders[0].id;
const staffBulkLine=sqlite.prepare('SELECT purchase_unit_cost_cents FROM purchase_order_items WHERE purchase_order_id=?').get(staffBulkPoId);
if(staffBulkLine.purchase_unit_cost_cents!==20000)throw new Error('staff bulk PO tampering changed cost '+JSON.stringify(staffBulkLine));
const staffReceiptResponse=await worker.fetch(new Request('https://erp.test/api/receipts',{method:'POST',headers:{'content-type':'application/json','cookie':`erp_session=${staffToken}`,'origin':'https://erp.test'},body:JSON.stringify({purchase_order_id:staffBulkPoId,location_id:1,receipt_no:'GRN-STAFF-TEST',idempotency_key:'staff-receipt-cost-tamper',receipt_date:'2026-12-14',lines:[{purchase_order_item_id:sqlite.prepare('SELECT id FROM purchase_order_items WHERE purchase_order_id=?').get(staffBulkPoId).id,purchase_quantity:1,purchase_unit_cost_cents:1}]})}),{DB:d1,ASSETS:{fetch:()=>new Response('asset')}});
const staffReceiptBody=await staffReceiptResponse.json();if(staffReceiptResponse.status!==201)throw new Error('staff receipt failed '+JSON.stringify(staffReceiptBody));
const staffAp=sqlite.prepare("SELECT amount_cents FROM ap_entries WHERE source_type='purchase_receipt' AND source_id=(SELECT id FROM purchase_receipts WHERE idempotency_key='staff-receipt-cost-tamper')").get();
if(staffAp?.amount_cents!==20000)throw new Error('staff receipt tampering changed AP cost '+JSON.stringify(staffAp));

// First-owner initialization must remain singleton even when two requests race.
const bootSqlite=new DatabaseSync(':memory:');bootSqlite.exec('PRAGMA foreign_keys=ON');
for(const file of migrationFiles)bootSqlite.exec(fs.readFileSync(path.join(root,'migrations',file),'utf8'));
if(bootSqlite.prepare('SELECT COUNT(*) n FROM app_users').get().n!==0)throw new Error('migrations must not seed a shared/default admin account');
class BootStmt{constructor(sql){this.sql=sql;this.args=[]}bind(...args){this.args=args;return this}async all(){return {results:bootSqlite.prepare(this.sql).all(...this.args)}}async first(){return bootSqlite.prepare(this.sql).get(...this.args)||null}async run(){const r=bootSqlite.prepare(this.sql).run(...this.args);return {meta:{last_row_id:Number(r.lastInsertRowid||0),changes:Number(r.changes||0)}}}}
const bootDb={prepare(sql){return new BootStmt(sql)},async batch(stmts){bootSqlite.exec('BEGIN');try{const out=[];for(const st of stmts){const r=bootSqlite.prepare(st.sql).run(...st.args);out.push({meta:{last_row_id:Number(r.lastInsertRowid||0),changes:Number(r.changes||0)}})}bootSqlite.exec('COMMIT');return out}catch(e){bootSqlite.exec('ROLLBACK');throw e}}};
const bootstrapStatus=await worker.fetch(new Request('https://erp.test/api/auth/status'),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(bootstrapStatus.status!==200||(await bootstrapStatus.json()).initialized)throw new Error('fresh database must expose unauthenticated first-run status');
const bootstrapReq=(username)=>new Request('https://erp.test/api/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json','origin':'https://erp.test'},body:JSON.stringify({bootstrap_secret:'a-very-long-one-time-secret-for-bootstrap',username,display_name:username,password:'Strong-Test-Password-2026'})});
const bootEnv={DB:bootDb,ASSETS:{fetch:()=>new Response('asset')},BOOTSTRAP_ADMIN_PASSWORD:'a-very-long-one-time-secret-for-bootstrap'};
const weakBootstrap=await worker.fetch(new Request('https://erp.test/api/auth/bootstrap',{method:'POST',headers:{'content-type':'application/json','origin':'https://erp.test'},body:JSON.stringify({bootstrap_secret:bootEnv.BOOTSTRAP_ADMIN_PASSWORD,username:'admin',password:'weak-pass'})}),bootEnv);
if(weakBootstrap.status!==400||bootSqlite.prepare('SELECT COUNT(*) n FROM app_users').get().n!==0)throw new Error('bootstrap must reject short shared/default passwords without creating an account');
const bootResults=await Promise.all([worker.fetch(bootstrapReq('first-owner'),bootEnv),worker.fetch(bootstrapReq('second-owner'),bootEnv)]);
const bootStatuses=bootResults.map(x=>x.status).sort((a,b)=>a-b);
if(bootStatuses[0]!==200||bootStatuses[1]!==409)throw new Error('concurrent first-owner bootstrap must allow exactly one owner '+JSON.stringify(bootStatuses));
if(bootSqlite.prepare('SELECT COUNT(*) n FROM app_users').get().n!==1||bootSqlite.prepare('SELECT COUNT(*) n FROM app_bootstrap_lock').get().n!==1)throw new Error('bootstrap guard allowed more than one initial account');
const firstBoot=bootResults.find(x=>x.status===200);const firstBootBody=await firstBoot.json();if(!firstBootBody.user?.must_change_password)throw new Error('first owner must be forced to change the bootstrap password');

if(firstBootBody.user?.position_name!=='老板'||!firstBootBody.user?.permissions?.includes('*'))throw new Error('bootstrap owner did not receive system owner position');
const bootCookie=firstBoot.headers.get('set-cookie')?.match(/erp_session=([^;]+)/)?.[1];if(!bootCookie)throw new Error('bootstrap owner session cookie missing');
const cookieHeader=firstBoot.headers.get('set-cookie')||'';if(!/HttpOnly/i.test(cookieHeader)||!/Secure/i.test(cookieHeader)||!/SameSite=Strict/i.test(cookieHeader))throw new Error('session cookie must be HttpOnly, Secure and SameSite');
if(!bootSqlite.prepare('SELECT last_login_at FROM app_users WHERE username=?').get(firstBootBody.user.username)?.last_login_at)throw new Error('successful login must record last_login_at');
if(bootSqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='login' AND entity_type='app_user'").get().n!==1)throw new Error('successful login must be audited');
const initializedStatus=await worker.fetch(new Request('https://erp.test/api/auth/status'),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if((await initializedStatus.json()).initialized!==true)throw new Error('initialized database status must disable first-run bootstrap');
const ownerHeaders={'content-type':'application/json','cookie':`erp_session=${bootCookie}`,'origin':'https://erp.test'};
const ownerPasswordChange=await worker.fetch(new Request('https://erp.test/api/auth/change-password',{method:'POST',headers:ownerHeaders,body:JSON.stringify({new_password:'Owner-New-Password-2026'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});if(ownerPasswordChange.status!==200)throw new Error('owner must be able to complete forced password change');
const positionsResponse=await worker.fetch(new Request('https://erp.test/api/positions',{headers:ownerHeaders}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
const positions=await positionsResponse.json();if(positionsResponse.status!==200||!positions.some(x=>x.code==='cashier')||!positions.some(x=>x.code==='manager'))throw new Error('built-in cashier/manager positions missing '+JSON.stringify(positions));
const cashierPosition=positions.find(x=>x.code==='cashier');
const createUserResponse=await worker.fetch(new Request('https://erp.test/api/users',{method:'POST',headers:ownerHeaders,body:JSON.stringify({username:'cashier01',display_name:'Cashier One',position_id:cashierPosition.id,password:'Cashier-First-Password-2026'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
const createdUser=await createUserResponse.json();if(createUserResponse.status!==201||!createdUser.id)throw new Error('owner could not create employee account '+JSON.stringify(createdUser));
const renameUserResponse=await worker.fetch(new Request(`https://erp.test/api/users/${createdUser.id}`,{method:'PUT',headers:ownerHeaders,body:JSON.stringify({username:'cashier-renamed',display_name:'Cashier One',position_id:cashierPosition.id,is_active:true})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(renameUserResponse.status!==200||bootSqlite.prepare('SELECT username FROM app_users WHERE id=?').get(createdUser.id)?.username!=='cashier-renamed')throw new Error('owner could not update employee username');
const weakUserPassword=await worker.fetch(new Request('https://erp.test/api/users',{method:'POST',headers:ownerHeaders,body:JSON.stringify({username:'weak-user',display_name:'Weak User',position_id:cashierPosition.id,password:'111122223333'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(weakUserPassword.status!==400||bootSqlite.prepare('SELECT COUNT(*) n FROM app_users WHERE username=?').get('weak-user')?.n!==0)throw new Error('employee creation must reject weak passwords');
const userCount=bootSqlite.prepare('SELECT COUNT(*) n FROM app_users').get().n;if(userCount!==2)throw new Error('bootstrap should create one owner; additional account should only be created through owner UI');
let secondOwnerBlocked=false;try{bootSqlite.prepare("INSERT INTO app_users(username,display_name,password_salt,password_hash,role) VALUES('second-owner-direct','Second Owner','s','h','owner')").run()}catch{secondOwnerBlocked=true}if(!secondOwnerBlocked)throw new Error('database must enforce one highest-privilege owner account');
let promotionBlocked=false;try{bootSqlite.prepare("UPDATE app_users SET role='owner' WHERE username='cashier-renamed'").run()}catch{promotionBlocked=true}if(!promotionBlocked)throw new Error('database must prevent promoting employees to owner');
const ownerCreateResponse=await worker.fetch(new Request('https://erp.test/api/users',{method:'POST',headers:ownerHeaders,body:JSON.stringify({username:'secondboss',display_name:'Second Boss',position_id:positions.find(x=>x.code==='owner').id,password:'Second-Owner-Password-2026'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(ownerCreateResponse.status!==400)throw new Error('owner position must not be assigned to newly created employees');
const customPositionResponse=await worker.fetch(new Request('https://erp.test/api/positions',{method:'POST',headers:ownerHeaders,body:JSON.stringify({name:'盘点专员',description:'只可查看货品与盘点',permissions:['dashboard.view','items.view','stock.counts.view']})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
const customPosition=await customPositionResponse.json();if(customPositionResponse.status!==201||!customPosition.id)throw new Error('custom position creation failed '+JSON.stringify(customPosition));
const failedCashierLogin=await worker.fetch(new Request('https://erp.test/api/auth/login',{method:'POST',headers:{'content-type':'application/json','origin':'https://erp.test'},body:JSON.stringify({username:'cashier-renamed',password:'incorrect-password'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(failedCashierLogin.status!==401||bootSqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='login_failed'").get().n<1)throw new Error('failed login must be recorded and audited');
const cashierLogin=await worker.fetch(new Request('https://erp.test/api/auth/login',{method:'POST',headers:{'content-type':'application/json','origin':'https://erp.test'},body:JSON.stringify({username:'cashier-renamed',password:'Cashier-First-Password-2026'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(cashierLogin.status!==200)throw new Error('new staff account login failed '+JSON.stringify(await cashierLogin.json()));
const cashierCookie=cashierLogin.headers.get('set-cookie')?.match(/erp_session=([^;]+)/)?.[1];
const userListResponse=await worker.fetch(new Request('https://erp.test/api/users',{headers:ownerHeaders}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
const userList=await userListResponse.json();if(!userList.find(x=>x.id===createdUser.id)?.last_login_at)throw new Error('user management must expose last login time');
const deniedFinance=await worker.fetch(new Request('https://erp.test/api/reports/summary',{headers:{'cookie':`erp_session=${cashierCookie}`}}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(deniedFinance.status!==403)throw new Error('cashier without finance permission should be denied');
const cashierLogout=await worker.fetch(new Request('https://erp.test/api/auth/logout',{method:'POST',headers:{...ownerHeaders,cookie:`erp_session=${cashierCookie}`},body:'{}'}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(cashierLogout.status!==200||bootSqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='logout' AND entity_type='app_user'").get().n!==1)throw new Error('logout must revoke the session and write an audit event');
const softDeleteResponse=await worker.fetch(new Request(`https://erp.test/api/users/${createdUser.id}`,{method:'DELETE',headers:ownerHeaders,body:'{}'}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(softDeleteResponse.status!==200||bootSqlite.prepare('SELECT is_active FROM app_users WHERE id=?').get(createdUser.id)?.is_active!==0)throw new Error('owner could not soft-delete an employee');
const deletedLogin=await worker.fetch(new Request('https://erp.test/api/auth/login',{method:'POST',headers:{'content-type':'application/json','origin':'https://erp.test'},body:JSON.stringify({username:'cashier-renamed',password:'Cashier-First-Password-2026'})}),{DB:bootDb,ASSETS:{fetch:()=>new Response('asset')}});
if(deletedLogin.status!==401)throw new Error('soft-deleted employee must not be able to log in');

console.log('PASS: migrations, sales BOM, duplicate import, atomic reversal, purchase-unit receiving, AP invoice, source-receipt-bound return quantity/warehouse guard, AP credit note, AP payment and bank transaction idempotency, weekly targets, transfer idempotency, supplier-grouped internal PO generation (no supplier sending), draft PO editing, received PO edit lock, PO idempotency, stock-count draft cancellation, staff cost isolation including bulk PO and receipt API tampering, concurrent bootstrap singleton guard, one-owner bootstrap, strong password policy, weak password rejection, employee account creation, soft deletion, editable job positions, and server-side permission enforcement');
