import test,{before,after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createPool} from '../src/config/database.js';
import {fixture,poll,requireTestDatabase} from '../harness/fixtures.js';
import {checkInvariants} from '../harness/invariants.js';

const pool=createPool();
const urls=process.env.API_URLS.split(',');
before(()=>requireTestDatabase(pool));
after(()=>pool.end());
afterEach(async()=>assert.deepEqual(await checkInvariants(pool),[]));
async function request(url,path,options={}) {
  const response=await fetch(url+path,{...options,signal:AbortSignal.timeout(30000)});
  return {status:response.status,body:await response.json()};
}

test('inventory read endpoint reports persisted counters, filters and rejects invalid limits',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:5,safety:2},{node:'N',sku:'B',stock:3}]);
  const held=await request(urls[0],'/reservations',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':f.key('hold')},body:JSON.stringify({lines:[{skuId:f.sku('A'),quantity:2}]})});
  assert.equal(held.status,201);
  const inventory=await request(urls[1],`/inventory?skuId=${encodeURIComponent(f.sku('A'))}`);
  assert.equal(inventory.status,200);
  assert.equal(inventory.body.total,1);
  assert.equal(inventory.body.rows[0].available,3);
  assert.equal(inventory.body.rows[0].reserved,2);
  assert.equal(inventory.body.rows[0].sellable,1);
  assert.ok(inventory.body.refreshedAt);
  assert.equal((await request(urls[0],'/inventory?limit=999')).status,400);
});

test('reservation read endpoint returns persisted expiry and held node lines',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:4}]);
  const created=await request(urls[0],'/reservations',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':f.key('hold')},body:JSON.stringify({lines:[{skuId:f.sku('A'),quantity:2}]})});
  const view=await request(urls[1],`/reservations/${created.body.reservationId}`);
  assert.equal(view.status,200);
  assert.equal(view.body.state,'HELD');
  assert.equal(view.body.lines[0].quantity,2);
  assert.ok(Date.parse(view.body.expiresAt)>Date.now());
  assert.equal((await request(urls[0],'/reservations/nope')).status,400);
  assert.equal((await request(urls[0],'/reservations/0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a')).status,404);
});

test('recent activity shows reservations and linked orders created through either replica',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:3}]);
  const held=await request(urls[0],'/reservations',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':f.key('hold')},body:JSON.stringify({lines:[{skuId:f.sku('A'),quantity:1}]})});
  assert.equal(held.status,201);
  const reservationId=held.body.reservationId;
  const before=await request(urls[1],'/activity?limit=5');
  assert.equal(before.status,200);
  assert.equal(before.body.rows.find(row=>row.reservationId===reservationId)?.reservationState,'HELD');
  const checkout=await request(urls[1],'/checkout',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':f.key('checkout')},body:JSON.stringify({reservationId})});
  assert.ok([201,409].includes(checkout.status));
  const after=await request(urls[0],'/activity?limit=5');
  const row=after.body.rows.find(item=>item.reservationId===reservationId);
  assert.equal(row.orderId,checkout.body.orderId);
  assert.ok(['CONFIRMED','PAYMENT_DECLINED','PAYMENT_FAILED'].includes(row.orderState));
  assert.equal((await request(urls[0],'/activity?limit=0')).status,400);
  assert.equal((await request(urls[0],'/activity?limit=26')).status,400);
  assert.equal((await request(urls[0],'/activity?limit=abc')).status,400);
});

test('order read endpoint exposes persisted payment state, shipment lines and events',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:2}]);
  const held=await request(urls[0],'/reservations',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':f.key('hold')},body:JSON.stringify({lines:[{skuId:f.sku('A'),quantity:1}]})});
  assert.equal(held.status,201);
  const checkout=await request(urls[1],'/checkout',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':f.key('checkout')},body:JSON.stringify({reservationId:held.body.reservationId})});
  const orderId=checkout.body.orderId;
  assert.ok(orderId);
  const terminal=await poll(async()=>{
    const result=await request(urls[0],`/orders/${orderId}`);
    return ['CONFIRMED','PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED'].includes(result.body.state)?result:null;
  },{timeoutMs:30000,intervalMs:50});
  assert.equal(terminal.status,200);
  assert.ok(terminal.body.timeline.length>=2);
  assert.equal(terminal.body.shipments.reduce((sum,line)=>sum+line.quantity,0),terminal.body.state==='CONFIRMED'?1:0);
  assert.equal((await request(urls[0],'/orders/not-an-id')).status,400);
  assert.equal((await request(urls[0],'/orders/0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a')).status,404);
});
