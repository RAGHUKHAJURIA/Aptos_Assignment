import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPool} from '../src/config/database.js';
import {fixture,poll,requireTestDatabase} from '../harness/fixtures.js';
import {startReplica,stopReplica,runNode} from '../harness/processes.js';
import {checkInvariants} from '../harness/invariants.js';

test('SIGKILL after provider commit: surviving replica reclaims lease and confirms exactly once',{timeout:45000},async()=>{
  const admin=createPool();
  await requireTestDatabase(admin);
  // A separate owned database ensures exactly these two APIs can claim the crash fixture,
  // even when the suite targets already-running Compose replicas.
  const name='aptos_phase1_test_crash'+randomUUID().replaceAll('-','');
  const url=new URL(process.env.DATABASE_URL); url.pathname='/'+name;
  const env={...process.env,DATABASE_URL:url.href,PROVIDER_DATABASE_URL:url.href,PHASE1_TEST:'1',CHECKOUT_TEST_HOOKS:'1'};
  const pool=createPool(url.href);
  let created=false,provider; const replicas=[];
  try {
    await admin.query('CREATE DATABASE "'+name+'"'); created=true;
    await runNode(['src/migrate.js'],env);
    provider=await startReplica({script:'harness/payment-provider.js',env:{...env,MOCK_TEST_CONTROLS:'1'}});
    env.PAYMENT_URL=provider.url;
    for(const replica of ['crash-left','crash-right']) replicas.push(await startReplica({env:{...env,REPLICA_ID:replica}}));
    const f=await fixture(pool,[{node:'N',sku:'A',stock:1}]);
    async function post(base,path,key,body) {
      const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
      return {status:response.status,body:await response.json()};
    }
    const held=await post(replicas[0].url,'/reservations',f.key('hold'),{lines:[{skuId:f.sku('A'),quantity:1}]});
    assert.equal(held.status,201);
    const reservationId=held.body.reservationId,key=f.key('checkout');
    await pool.query("INSERT INTO mock_provider.test_controls(reservation_id,mode) VALUES ($1,'approve')",[reservationId]);
    await pool.query('INSERT INTO mock_provider.worker_gates(reservation_id) VALUES ($1)',[reservationId]);
    const original=post(replicas[0].url,'/checkout',key,{reservationId}).catch(error=>({disconnected:error.name}));
    const gate=await poll(async()=>{
      const row=(await pool.query('SELECT * FROM mock_provider.worker_gates WHERE reservation_id=$1 AND reached',[reservationId])).rows[0];
      return row;
    });
    const before=(await pool.query(`SELECT o.*,e.charge_id AS effect FROM orders o
      JOIN mock_provider.charge_effects e ON e.charge_id=o.charge_id WHERE o.reservation_id=$1`,[reservationId])).rows[0];
    assert.equal(before.state,'PAYMENT_PENDING');
    assert.equal(before.claim_token,gate.claim_token);
    assert.equal(before.claimed_by,gate.replica);
    assert.ok(before.effect);
    const owner=gate.replica==='crash-left'?0:1, survivor=1-owner;
    await stopReplica(replicas[owner],'SIGKILL');
    assert.equal(replicas[owner].child.signalCode,'SIGKILL');
    assert.ok((await fetch(provider.url+'/ready',{signal:AbortSignal.timeout(1000)})).ok);
    assert.ok((await fetch(replicas[survivor].url+'/ready',{signal:AbortSignal.timeout(1000)})).ok);
    const result=await post(replicas[survivor].url,'/checkout',key,{reservationId});
    assert.equal(result.status,201);
    assert.deepEqual(await post(replicas[survivor].url,'/checkout',key,{reservationId}),result);
    const final=(await pool.query(`SELECT o.id,o.state,o.charge_id,c.submissions,i.reserved,i.sold,
      (SELECT count(*) FROM mock_provider.charge_effects e WHERE e.order_id=o.id)::int AS charge_effects,
      (SELECT count(*) FROM orders other WHERE other.reservation_id=o.reservation_id)::int AS orders
      FROM orders o JOIN mock_provider.charges c ON c.id=o.charge_id
      JOIN reservation_lines l ON l.reservation_id=o.reservation_id
      JOIN inventory i USING(node_id,sku_id) WHERE o.reservation_id=$1`,[reservationId])).rows[0];
    assert.equal(final.state,'CONFIRMED'); assert.equal(final.reserved,0); assert.equal(final.sold,1);
    assert.equal(final.orders,1); assert.equal(final.charge_effects,1); assert.ok(final.submissions>=2);
    const events=(await pool.query('SELECT replica,from_state,to_state,reason FROM order_events WHERE order_id=$1 ORDER BY id',[final.id])).rows;
    assert.ok(events.some(e=>e.replica===(survivor===0?'crash-left':'crash-right') && e.to_state==='CONFIRMED'));
    assert.deepEqual(await checkInvariants(pool),[]);
    await original;
    console.log('CRASH PROOF '+JSON.stringify({gate,final,events}));
  } finally {
    await Promise.all(replicas.map(r=>stopReplica(r)));
    if(provider) await stopReplica(provider);
    await pool.end();
    // Only the generated, explicitly created database is ever removed.
    if(created && /^aptos_phase1_test_crash[a-f0-9]{32}$/.test(name)) await admin.query('DROP DATABASE "'+name+'"');
    await admin.end();
  }
});
