import test,{before,after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPool} from '../src/config/database.js';
import {fixture,poll,inventorySnapshot,requireTestDatabase} from '../harness/fixtures.js';
import {checkInvariants} from '../harness/invariants.js';
import {readAllocationProposal} from '../src/models/allocation-model.js';
import {applyResult} from '../src/models/checkout-model.js';

const pool=createPool();
const urls=process.env.API_URLS.split(',');
before(()=>requireTestDatabase(pool));
after(()=>pool.end());
afterEach(async()=>assert.deepEqual(await checkInvariants(pool),[]));
async function post(url,path,key,body) {
  const response=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
    body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
  return {status:response.status,body:await response.json()};
}
async function hold(f,lines,url=urls[0],label='hold') {
  const result=await post(url,'/reservations',f.key(label),{lines:lines.map(([sku,quantity])=>({skuId:f.sku(sku),quantity}))});
  assert.equal(result.status,201);
  await pool.query("INSERT INTO mock_provider.test_controls(reservation_id,mode,pending) VALUES ($1,'timeout_charge',true)",[result.body.reservationId]);
  return result.body;
}
async function paidClaim(f,reservationId,url=urls[0],label='checkout') {
  const key=f.key(label);
  const pending=post(url,'/checkout',key,{reservationId});
  const order=await poll(async()=>{
    const row=(await pool.query('SELECT * FROM orders WHERE reservation_id=$1',[reservationId])).rows[0];
    if(!row || row.state!=='PAYMENT_UNKNOWN') return null;
    const effect=(await pool.query('SELECT 1 FROM mock_provider.charge_effects WHERE charge_id=$1',[row.charge_id])).rowCount;
    return effect?row:null;
  });
  const claim=(await pool.query(`UPDATE orders SET state='PAID',claim_token=$2,
    claimed_by=$3,lease_until=clock_timestamp()+interval '30 seconds' WHERE id=$1 RETURNING *`,
    [order.id,randomUUID(),url])).rows[0];
  return {claim,pending,key};
}
async function finish(f,holdResult,paid,proposal,url=urls[1]) {
  assert.equal(await applyResult(pool,paid.claim,{status:'FULFIL',proposal},100),true);
  const result=await paid.pending;
  assert.equal(result.status,201);
  assert.deepEqual(await post(url,'/checkout',paid.key,{reservationId:holdResult.reservationId}),result);
  return result;
}

test('atomic reassignment releases old rows, sells new rows, and preserves shared rows',async()=>{
  const f=await fixture(pool,[
    {node:'N1',sku:'A',stock:1,distanceKm:5},{node:'N1',sku:'B',stock:1,distanceKm:5},
    {node:'N2',sku:'A',stock:1,distanceKm:30},
    {node:'W',sku:'A',stock:1,distanceKm:6},{node:'W',sku:'B',stock:1,distanceKm:6}]);
  const h=await hold(f,[['A',2],['B',1]]);
  const paid=await paidClaim(f,h.reservationId);
  const proposal=await readAllocationProposal(pool,paid.claim);
  assert.deepEqual(proposal.lines,[
    {nodeId:f.node('N1'),skuId:f.sku('A'),quantity:1},
    {nodeId:f.node('N1'),skuId:f.sku('B'),quantity:1},
    {nodeId:f.node('W'),skuId:f.sku('A'),quantity:1}]);
  const result=await finish(f,h,paid,proposal);
  assert.deepEqual(result.body.shipments,proposal.lines);
  const byRow=new Map((await inventorySnapshot(pool,f)).map(r=>[r.node_id.slice(f.prefix.length+1)+'/'+r.sku_id.slice(f.prefix.length+1),r]));
  assert.deepEqual([byRow.get('N1/A').available,byRow.get('N1/A').sold],[0,1]);
  assert.deepEqual([byRow.get('N1/B').available,byRow.get('N1/B').sold],[0,1]);
  assert.deepEqual([byRow.get('N2/A').available,byRow.get('N2/A').sold],[1,0]);
  assert.deepEqual([byRow.get('W/A').available,byRow.get('W/A').sold],[0,1]);
  assert.deepEqual([byRow.get('W/B').available,byRow.get('W/B').sold],[1,0]);
});

test('stale proposal falls back to own hold and replay keeps actual committed lines',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:1,distanceKm:20},{node:'W',sku:'A',stock:1,distanceKm:1}]);
  const h=await hold(f,[['A',1]]);
  const paid=await paidClaim(f,h.reservationId);
  const proposal=await readAllocationProposal(pool,paid.claim);
  assert.equal(proposal.lines[0].nodeId,f.node('W'));
  // Controlled intervening capacity removal after search, before stock locks.
  await pool.query('UPDATE inventory SET initial=initial-1,available=available-1 WHERE node_id=$1 AND sku_id=$2',[f.node('W'),f.sku('A')]);
  const result=await finish(f,h,paid,proposal);
  assert.deepEqual(result.body.shipments,h.lines);
  assert.equal((await pool.query('SELECT count(*) FROM mock_provider.charge_effects WHERE order_id=$1',[paid.claim.id])).rows[0].count,'1');
});

test('two paid checkouts compete for one closer unit; loser confirms its own hold',async()=>{
  const f=await fixture(pool,[{node:'N1',sku:'A',stock:1,distanceKm:20},
    {node:'N2',sku:'A',stock:1,distanceKm:30},{node:'W',sku:'A',stock:1,distanceKm:1}]);
  const h1=await hold(f,[['A',1]],urls[0],'hold1');
  const h2=await hold(f,[['A',1]],urls[1],'hold2');
  const p1=await paidClaim(f,h1.reservationId,urls[0],'checkout1');
  const p2=await paidClaim(f,h2.reservationId,urls[1],'checkout2');
  // Barrier: both proposals are read before either terminal transaction begins.
  const [a,b]=await Promise.all([readAllocationProposal(pool,p1.claim),readAllocationProposal(pool,p2.claim)]);
  assert.equal(a.lines[0].nodeId,f.node('W'));
  assert.equal(b.lines[0].nodeId,f.node('W'));
  assert.deepEqual(await Promise.all([
    applyResult(pool,p1.claim,{status:'FULFIL',proposal:a},100),
    applyResult(pool,p2.claim,{status:'FULFIL',proposal:b},100)]),[true,true]);
  const [r1,r2]=await Promise.all([p1.pending,p2.pending]);
  assert.equal(r1.status,201); assert.equal(r2.status,201);
  assert.equal([r1,r2].filter(r=>r.body.shipments[0].nodeId===f.node('W')).length,1);
  assert.equal((await inventorySnapshot(pool,f)).reduce((sum,row)=>sum+row.sold,0),2);
  assert.deepEqual(await post(urls[1],'/checkout',p1.key,{reservationId:h1.reservationId}),r1);
  assert.deepEqual(await post(urls[0],'/checkout',p2.key,{reservationId:h2.reservationId}),r2);
});

test('reassignment write failure rolls back and same claim can retry',async()=>{
  const f=await fixture(pool,[{node:'N',sku:'A',stock:1,distanceKm:20},{node:'W',sku:'A',stock:1,distanceKm:1}]);
  const h=await hold(f,[['A',1]]);
  const paid=await paidClaim(f,h.reservationId);
  const proposal=await readAllocationProposal(pool,paid.claim);
  const before=await inventorySnapshot(pool,f);
  let inject=true;
  const faulty={connect:async()=>{
    const client=await pool.connect();
    return {release:broken=>client.release(broken),query:(sql,params)=>{
      if(inject && sql.startsWith('INSERT INTO shipment_lines')) {inject=false;return Promise.reject(new Error('Injected shipment write failure'));}
      return client.query(sql,params);
    }};
  }};
  await assert.rejects(applyResult(faulty,paid.claim,{status:'FULFIL',proposal},100),/Injected shipment/);
  assert.deepEqual(await inventorySnapshot(pool,f),before);
  assert.equal((await pool.query('SELECT count(*) FROM shipment_lines WHERE order_id=$1',[paid.claim.id])).rows[0].count,'0');
  assert.equal((await pool.query('SELECT state FROM orders WHERE id=$1',[paid.claim.id])).rows[0].state,'PAID');
  const result=await finish(f,h,paid,proposal);
  assert.deepEqual(result.body.shipments,proposal.lines);
  assert.equal((await pool.query('SELECT count(*) FROM mock_provider.charge_effects WHERE order_id=$1',[paid.claim.id])).rows[0].count,'1');
});

test('snapshot reuses own protected hold but excludes another carts reserved unit',async()=>{
  const f=await fixture(pool,[{node:'N1',sku:'A',stock:3,safety:2,distanceKm:20},
    {node:'N2',sku:'A',stock:1,distanceKm:1}]);
  const one=await post(urls[0],'/reservations',f.key('own'),{lines:[{skuId:f.sku('A'),quantity:1}]});
  const two=await post(urls[1],'/reservations',f.key('other'),{lines:[{skuId:f.sku('A'),quantity:1}]});
  assert.equal(one.status,201);assert.equal(two.status,201);
  const proposal=await readAllocationProposal(pool,{reservation_id:one.body.reservationId});
  assert.deepEqual(proposal.lines,one.body.lines);
  const rows=await inventorySnapshot(pool,f);
  assert.deepEqual(rows.map(r=>[r.available,r.reserved,r.safety_stock]),[[2,1,2],[0,1,0]]);
});
