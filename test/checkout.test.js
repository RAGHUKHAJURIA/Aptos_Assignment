import test,{before,after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPool} from '../src/config/database.js';
import {fixture,inventorySnapshot,poll,requireTestDatabase} from '../harness/fixtures.js';
import {checkInvariants} from '../harness/invariants.js';
import {applyResult} from '../src/models/checkout-model.js';

const pool=createPool();
const urls=process.env.API_URLS.split(',');
before(()=>requireTestDatabase(pool));
after(()=>pool.end());
afterEach(async()=>assert.deepEqual(await checkInvariants(pool),[]));
async function post(url,path,key,body,signal=AbortSignal.timeout(30000)) {
  const headers={'Content-Type':'application/json'};
  if(key!==undefined) headers['Idempotency-Key']=key;
  const response=await fetch(url+path,{method:'POST',headers,body:JSON.stringify(body),signal});
  return {status:response.status,body:await response.json()};
}
async function setup(mode='approve',stock=3) {
  const f=await fixture(pool,[{node:'N',sku:'A',stock}]);
  const hold=await post(urls[0],'/reservations',f.key('hold'),{lines:[{skuId:f.sku('A'),quantity:stock}]});
  assert.equal(hold.status,201);
  const id=hold.body.reservationId;
  await pool.query('INSERT INTO mock_provider.test_controls(reservation_id,mode) VALUES ($1,$2)',[id,mode]);
  return {f,id,held:hold.body.lines,key:f.key('checkout')};
}
const checkout=(s,url=urls[0],key=s.key,signal)=>post(url,'/checkout',key,{reservationId:s.id},signal);
const order=async s=>(await pool.query('SELECT * FROM orders WHERE reservation_id=$1',[s.id])).rows[0];
async function assertEffects(s,state,{sold=0,charge=0,refund=0}={}) {
  const o=await order(s);
  assert.equal(o.state,state);
  const stock=await inventorySnapshot(pool,s.f);
  assert.equal(stock[0].reserved,0);
  assert.equal(stock[0].sold,sold);
  assert.equal((await pool.query('SELECT count(*) FROM orders WHERE reservation_id=$1',[s.id])).rows[0].count,'1');
  assert.equal((await pool.query('SELECT count(*) FROM mock_provider.charge_effects WHERE order_id=$1',[o.id])).rows[0].count,String(charge));
  assert.equal((await pool.query('SELECT count(*) FROM mock_provider.refunds WHERE charge_id=$1',[o.charge_id])).rows[0].count,String(refund));
  assert.equal((await pool.query('SELECT count(*) FROM shipment_lines WHERE order_id=$1',[o.id])).rows[0].count,sold?'1':'0');
}
test('checkout happy path confirms held allocations with one durable provider charge',async()=>{
  const s=await setup();
  const result=await checkout(s);
  assert.equal(result.status,201);
  assert.deepEqual(result.body.shipments,s.held);
  assert.equal((await pool.query('SELECT state FROM reservations WHERE id=$1',[s.id])).rows[0].state,'CONSUMED');
  await assertEffects(s,'CONFIRMED',{sold:3,charge:1});
  assert.deepEqual(await checkout(s,urls[1]),result);
  const o=await order(s);
  const details={orderId:o.id,reservationId:s.id,amount:o.amount,currency:o.currency};
  assert.equal((await post(process.env.PAYMENT_URL,'/charges/'+o.charge_id,'ignored',details)).body.status,'APPROVED');
  assert.equal((await post(process.env.PAYMENT_URL,'/charges/'+o.charge_id,'ignored',{...details,amount:'1'})).status,409);
  assert.equal((await post(process.env.PAYMENT_URL,'/charges/'+randomUUID(),'ignored',details)).status,409);
  await assertEffects(s,'CONFIRMED',{sold:3,charge:1});
});
test('decline releases once and replays its durable terminal response',async()=>{
  const s=await setup('decline');
  const result=await checkout(s);
  assert.equal(result.status,409);
  assert.equal(result.body.error.code,'PAYMENT_DECLINED');
  assert.deepEqual(await checkout(s,urls[1]),result);
  await assertEffects(s,'PAYMENT_DECLINED');
  assert.equal((await inventorySnapshot(pool,s.f))[0].available,3);
});

for (const mode of ['timeout_charge','timeout_no_charge']) {
  test(mode+': unknown outcome protects hold through lookup errors and expired cart deadline',async()=>{
    const s=await setup(mode);
    await pool.query('UPDATE mock_provider.test_controls SET pending=true,lookup_errors=2 WHERE reservation_id=$1',[s.id]);
    const pending=checkout(s);
    try {
      await poll(async()=> (await order(s))?.state==='PAYMENT_UNKNOWN');
      await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[s.id]);
      await poll(async()=> (await pool.query('SELECT lookup_errors FROM mock_provider.test_controls WHERE reservation_id=$1',[s.id])).rows[0].lookup_errors===0);
      // Ambiguous missing is also not a no-charge result.
      await pool.query('UPDATE mock_provider.test_controls SET missing=true WHERE reservation_id=$1',[s.id]);
      await poll(async()=> (await order(s)).last_reason==='provider HTTP 404');
      const held=await inventorySnapshot(pool,s.f);
      assert.equal(held[0].reserved,3); assert.equal(held[0].sold,0);
      assert.equal((await pool.query('SELECT state FROM reservations WHERE id=$1',[s.id])).rows[0].state,'CHECKOUT_PENDING');
      assert.equal((await pool.query('SELECT count(*) FROM shipment_lines WHERE order_id=$1',[(await order(s)).id])).rows[0].count,'0');
    } finally { await pool.query('UPDATE mock_provider.test_controls SET pending=false,missing=false,lookup_errors=0 WHERE reservation_id=$1',[s.id]); }
    const result=await pending;
    assert.equal(result.status,mode==='timeout_charge'?201:409);
    await assertEffects(s,mode==='timeout_charge'?'CONFIRMED':'PAYMENT_FAILED',{sold:mode==='timeout_charge'?3:0,charge:mode==='timeout_charge'?1:0});
    assert.deepEqual(await checkout(s,urls[1]),result);
  });
}

test('same-key overlap and disconnected caller attach to one durable checkout',async()=>{
  const s=await setup('timeout_charge');
  await pool.query('UPDATE mock_provider.test_controls SET pending=true WHERE reservation_id=$1',[s.id]);
  const controller=new AbortController();
  const abandoned=checkout(s,urls[0],s.key,controller.signal).catch(error=>error);
  await poll(async()=> (await order(s))?.state==='PAYMENT_UNKNOWN');
  controller.abort();
  assert.ok(await abandoned instanceof Error);
  const first=checkout(s,urls[0]),second=checkout(s,urls[1]);
  const conflict=await post(urls[1],'/checkout',s.key,{reservationId:randomUUID()});
  assert.equal(conflict.body.error.code,'IDEMPOTENCY_CONFLICT');
  await pool.query('UPDATE mock_provider.test_controls SET pending=false WHERE reservation_id=$1',[s.id]);
  const [a,b]=await Promise.all([first,second]);
  assert.equal(a.status,201); assert.deepEqual(a,b);
  assert.deepEqual(await checkout(s,urls[1]),a);
  await assertEffects(s,'CONFIRMED',{sold:3,charge:1});
});

test('different keys competing for the same reservation create one order and charge',async()=>{
  const s=await setup();
  const results=await Promise.all([checkout(s,urls[0]),checkout(s,urls[1],s.f.key('other'))]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  assert.equal(results.find(r=>r.status===409).body.error.code,'RESERVATION_CLAIMED');
  await assertEffects(s,'CONFIRMED',{sold:3,charge:1});
});

test('missing, expired, and invalid checkout requests never contact the provider',async()=>{
  const s=await setup();
  for(const key of [undefined,'',' ']) assert.equal((await post(urls[0],'/checkout',key,{reservationId:s.id})).status,400);
  assert.equal((await post(urls[0],'/checkout','invalid',{reservationId:'bad'})).status,400);
  const missing=await post(urls[0],'/checkout',s.f.key('missing'),{reservationId:randomUUID()});
  assert.equal(missing.body.error.code,'RESERVATION_NOT_FOUND');
  await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[s.id]);
  await poll(async()=> (await pool.query('SELECT state FROM reservations WHERE id=$1',[s.id])).rows[0].state==='EXPIRED');
  const expired=await checkout(s);
  assert.equal(expired.body.error.code,'RESERVATION_EXPIRED');
  assert.deepEqual(await checkout(s,urls[1]),expired);
  assert.equal(await order(s),undefined);
  assert.equal((await pool.query('SELECT count(*) FROM mock_provider.charges WHERE reservation_id=$1',[s.id])).rows[0].count,'0');
});

test('deadline is evaluated after obtaining the reservation lock',async()=>{
  const s=await setup();
  const client=await pool.connect(); let pending;
  try {
    await client.query('BEGIN');
    await client.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[s.id]);
    pending=checkout(s);
    await poll(async()=>Number((await pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].count)>0);
    await client.query('COMMIT');
    assert.equal((await pending).body.error.code,'RESERVATION_EXPIRED');
    assert.equal(await order(s),undefined);
  } finally { await client.query('ROLLBACK');client.release();if(pending) await pending; }
});

test('obsolete claim token cannot overwrite a newer lease or release stock',async()=>{
  const s=await setup('timeout_charge');
  await pool.query('UPDATE mock_provider.test_controls SET pending=true WHERE reservation_id=$1',[s.id]);
  const pending=checkout(s);
  await poll(async()=> (await order(s))?.state==='PAYMENT_UNKNOWN');
  const prior=await order(s);
  const fresh=(await pool.query("UPDATE orders SET claim_token=$2,lease_until=clock_timestamp()+interval '30 seconds',claimed_by='fencing-test' WHERE id=$1 RETURNING *",[prior.id,randomUUID()])).rows[0];
  try {
    assert.equal(await applyResult(pool,{...fresh,claim_token:randomUUID()},{status:'NO_CHARGE'},100),false);
    assert.equal(await applyResult(pool,{...fresh,state:'PAYMENT_PENDING'},{status:'DECLINED'},100),false);
    assert.equal((await order(s)).claim_token,fresh.claim_token);
    assert.equal((await inventorySnapshot(pool,s.f))[0].reserved,3);
  } finally {
    await pool.query('UPDATE mock_provider.test_controls SET pending=false WHERE reservation_id=$1',[s.id]);
    await pool.query('UPDATE orders SET lease_until=clock_timestamp() WHERE id=$1',[prior.id]);
  }
  assert.equal((await pending).status,201);
});

test('permanent fulfilment failure refunds once despite a lost refund response',async()=>{
  const s=await setup();
  await pool.query('UPDATE fulfilment_nodes SET fulfilment_enabled=false WHERE id=$1',[s.f.node('N')]);
  await pool.query('UPDATE mock_provider.test_controls SET lose_refund_response=true WHERE reservation_id=$1',[s.id]);
  const result=await checkout(s);
  assert.equal(result.status,409); assert.equal(result.body.error.code,'REFUNDED');
  assert.deepEqual(await checkout(s,urls[1]),result);
  await assertEffects(s,'REFUNDED',{charge:1,refund:1});
  const o=await order(s);
  assert.ok((await pool.query('SELECT submissions FROM mock_provider.refunds WHERE id=$1',[o.refund_id])).rows[0].submissions>=2);
  assert.equal((await post(process.env.PAYMENT_URL,'/refunds/'+o.refund_id,'ignored',{chargeId:o.charge_id,amount:o.amount})).body.status,'REFUNDED');
  assert.equal((await post(process.env.PAYMENT_URL,'/refunds/'+o.refund_id,'ignored',{chargeId:o.charge_id,amount:'1'})).status,409);
  assert.equal((await post(process.env.PAYMENT_URL,'/refunds/'+randomUUID(),'ignored',{chargeId:o.charge_id,amount:o.amount})).status,409);
  assert.equal((await (await fetch(process.env.PAYMENT_URL+'/refunds/'+o.refund_id,{signal:AbortSignal.timeout(1000)})).json()).status,'REFUNDED');
  assert.equal((await inventorySnapshot(pool,s.f))[0].available,3);
});

test('last sellable unit race followed by deterministic successful checkout sells one unit',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:1}]);
  const held=await Promise.all(urls.map((url,i)=>post(url,'/reservations',f.key('last'+i),{lines:[{skuId:f.sku('A'),quantity:1}]})));
  assert.deepEqual(held.map(r=>r.status).sort(),[201,409]);
  const id=held.find(r=>r.status===201).body.reservationId;
  await pool.query("INSERT INTO mock_provider.test_controls(reservation_id,mode) VALUES ($1,'approve')",[id]);
  const s={f,id,key:f.key('checkout')};
  assert.equal((await checkout(s,urls[1])).status,201);
  await assertEffects(s,'CONFIRMED',{sold:1,charge:1});
});

test('transient failure during multi-node confirmation rolls back and retries without compensation',async()=>{
  const f=await fixture(pool,[{node:'N1',sku:'A',stock:2},{node:'N2',sku:'A',stock:2},{node:'N2',sku:'B',stock:1}]);
  const held=await post(urls[0],'/reservations',f.key('hold'),{lines:[{skuId:f.sku('A'),quantity:3},{skuId:f.sku('B'),quantity:1}]});
  const s={f,id:held.body.reservationId,key:f.key('checkout')};
  await pool.query("INSERT INTO mock_provider.test_controls(reservation_id,mode,pending) VALUES ($1,'timeout_charge',true)",[s.id]);
  const pending=checkout(s);
  await poll(async()=> (await order(s))?.state==='PAYMENT_UNKNOWN');
  // A private fixture installs a fresh PAID lease after verifying the provider charge.
  // This keeps normal workers out while a real transaction failure is injected.
  const o=await order(s);
  assert.equal((await pool.query('SELECT count(*) FROM mock_provider.charge_effects WHERE charge_id=$1',[o.charge_id])).rows[0].count,'1');
  const claim=(await pool.query("UPDATE orders SET state='PAID',claim_token=$2,claimed_by='failure-test',lease_until=clock_timestamp()+interval '30 seconds' WHERE id=$1 RETURNING *",[o.id,randomUUID()])).rows[0];
  let writes=0;
  const faulty={connect:async()=>{
    const client=await pool.connect();
    return {release:broken=>client.release(broken),query:(sql,params)=>{
      if(sql.startsWith('INSERT INTO shipment_lines') && ++writes===2) return Promise.reject(new Error('Injected transient write error'));
      return client.query(sql,params);
    }};
  }};
  try {
    await assert.rejects(applyResult(faulty,claim,{status:'FULFIL'},100),/Injected transient/);
    assert.equal((await order(s)).state,'PAID');
    assert.equal((await pool.query('SELECT count(*) FROM shipment_lines WHERE order_id=$1',[o.id])).rows[0].count,'0');
    assert.deepEqual((await inventorySnapshot(pool,f)).map(r=>r.sold),[0,0,0]);
    assert.equal((await pool.query('SELECT count(*) FROM mock_provider.refunds WHERE charge_id=$1',[o.charge_id])).rows[0].count,'0');
    assert.equal(await applyResult(pool,claim,{status:'FULFIL'},100),true);
  } finally {
    await pool.query('UPDATE mock_provider.test_controls SET pending=false WHERE reservation_id=$1',[s.id]);
    await pool.query('UPDATE orders SET lease_until=CASE WHEN claim_token IS NOT NULL THEN clock_timestamp() ELSE NULL END WHERE id=$1',[o.id]);
  }
  const result=await pending;
  assert.equal(result.status,201); assert.deepEqual(result.body.shipments,held.body.lines);
  assert.deepEqual((await inventorySnapshot(pool,f)).map(r=>[r.reserved,r.sold]),[[0,2],[0,1],[0,1]]);
});
