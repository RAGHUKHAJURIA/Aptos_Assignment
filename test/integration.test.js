import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createPool } from '../src/config/database.js';
import { normalizeCart } from '../src/services/cart-service.js';
import { reserve } from '../src/models/reservation-model.js';
import { fixture, inventorySnapshot, poll, requireTestDatabase } from '../harness/fixtures.js';
import { checkInvariants } from '../harness/invariants.js';
import { startReplica, stopReplica } from '../harness/processes.js';

const pool = createPool();
const urls = (process.env.API_URLS || '').split(',');
before(async () => {
  await requireTestDatabase(pool);
  assert.equal(urls.length, 2, 'Run npm run verify to start or target two replicas.');
});
after(async () => { await pool.end(); });
afterEach(async () => { assert.deepEqual(await checkInvariants(pool), []); });
async function post(url, key, lines) {
  const headers = { 'Content-Type': 'application/json' };
  if (key !== undefined) headers['Idempotency-Key'] = key;
  const response = await fetch(url + '/reservations', {
    method:'POST', headers, body:JSON.stringify({lines}), signal:AbortSignal.timeout(20000)
  });
  return { status:response.status, body:await response.json() };
}
async function waitForBlocked(count = 1) {
  await poll(async () => Number((await pool.query(
    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()"
  )).rows[0].count) >= count);
}
const line = (f, sku, quantity) => ({skuId:f.sku(sku),quantity});

test('startup: both replicas connect to the migrated shared database', async () => {
  for (const url of urls) assert.deepEqual(await (await fetch(url+'/ready',{signal:AbortSignal.timeout(3000)})).json(), {ready:true});
  assert.equal((await pool.query("SELECT count(*) FROM schema_migrations WHERE name='001_inventory.sql'")).rows[0].count,'1');
});

test('validation changes no stock; duplicate lines normalize', async () => {
  const f = await fixture(pool,[{node:'N1',sku:'A',stock:10}]);
  const initial = await inventorySnapshot(pool,f);
  for (const key of [undefined,'','   ']) assert.equal((await post(urls[0],key,[line(f,'A',1)])).status,400);
  for (const lines of [[],[line(f,'A',0)],[line(f,'A',-1)],[line(f,'A',1.5)],
    [line(f,'A','2')],[line(f,'A',2147483648)],[line(f,'A',2147483647),line(f,'A',1)]])
    assert.equal((await post(urls[0],f.key('invalid'),lines)).status,400);
  assert.deepEqual(await inventorySnapshot(pool,f),initial);
  assert.equal((await pool.query('SELECT count(*) FROM idempotency_records WHERE key LIKE $1',[f.prefix+'%'])).rows[0].count,'0');
  const held = await post(urls[0],f.key('valid'),[line(f,'A',1),line(f,'A',2)]);
  assert.equal(held.status,201);
  assert.deepEqual(held.body.lines,[{nodeId:f.node('N1'),skuId:f.sku('A'),quantity:3}]);
  assert.deepEqual(await post(urls[1],f.key('valid'),[line(f,'A',3)]),held);
});

test('multi-SKU cart splits nodes, records exact lines, and protects safety stock', async () => {
  const f = await fixture(pool,[
    {node:'N1',sku:'A',stock:3,safety:2},{node:'N2',sku:'A',stock:4,safety:1},
    {node:'N1',sku:'B',stock:2},{node:'N2',sku:'B',stock:2}
  ]);
  const held = await post(urls[0],f.key('hold'),[line(f,'B',3),line(f,'A',3)]);
  assert.equal(held.status,201);
  assert.deepEqual(held.body.lines,[
    {nodeId:f.node('N1'),skuId:f.sku('A'),quantity:1},
    {nodeId:f.node('N1'),skuId:f.sku('B'),quantity:2},
    {nodeId:f.node('N2'),skuId:f.sku('A'),quantity:2},
    {nodeId:f.node('N2'),skuId:f.sku('B'),quantity:1}
  ]);
  assert.deepEqual((await inventorySnapshot(pool,f)).map(r=>[r.available,r.reserved]),[[2,1],[0,2],[2,2],[1,1]]);
  assert.deepEqual((await pool.query(
    'SELECT node_id AS "nodeId",sku_id AS "skuId",quantity FROM reservation_lines WHERE reservation_id=$1 ORDER BY node_id,sku_id',
    [held.body.reservationId])).rows,held.body.lines);
  const before = await inventorySnapshot(pool,f);
  const rejected = await post(urls[1],f.key('short'),[line(f,'A',2)]);
  assert.equal(rejected.status,409);
  assert.equal(rejected.body.error.code,'OUT_OF_STOCK');
  assert.deepEqual(await inventorySnapshot(pool,f),before);
});

test('atomic failure leaves available line untouched and creates no hold lines', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:5},{node:'N',sku:'B',stock:0}]);
  const before = await inventorySnapshot(pool,f);
  const result = await post(urls[0],f.key('atomic'),[line(f,'A',2),line(f,'B',1)]);
  assert.equal(result.status,409);
  assert.deepEqual(await inventorySnapshot(pool,f),before);
  assert.equal((await pool.query('SELECT count(*) FROM reservation_lines WHERE node_id=$1',[f.node('N')])).rows[0].count,'0');
});

test('last-unit race across replicas produces exactly one winner', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:1}]);
  const results = await Promise.all(urls.map((url,i)=>post(url,f.key('race'+i),[line(f,'A',1)])));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  assert.equal(results.find(r=>r.status===409).body.error.code,'OUT_OF_STOCK');
  assert.equal((await inventorySnapshot(pool,f))[0].reserved,1);
  assert.equal((await pool.query('SELECT sum(quantity) AS n FROM reservation_lines WHERE node_id=$1',[f.node('N')])).rows[0].n,'1');
});

test('overlapping same-key requests wait and replay; reordered carts match; changed quantities conflict', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:10},{node:'N',sku:'B',stock:10}]);
  const blocker = await pool.connect();
  let requests;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM inventory WHERE node_id=$1 ORDER BY node_id,sku_id FOR UPDATE',[f.node('N')]);
    requests = Promise.all([
      post(urls[0],f.key('same'),[line(f,'B',1),line(f,'A',2)]),
      post(urls[1],f.key('same'),[line(f,'A',2),line(f,'B',1)])
    ]);
    await waitForBlocked(2);
    await blocker.query('COMMIT');
    const [a,b] = await requests;
    assert.equal(a.status,201);
    assert.deepEqual(b,a);
    assert.deepEqual(await post(urls[1],f.key('same'),[line(f,'B',1),line(f,'A',2)]),a);
    const conflict = await post(urls[0],f.key('same'),[line(f,'A',3),line(f,'B',1)]);
    assert.equal(conflict.status,409);
    assert.equal(conflict.body.error.code,'IDEMPOTENCY_CONFLICT');
    assert.deepEqual((await inventorySnapshot(pool,f)).map(r=>r.reserved),[2,1]);
    assert.equal((await pool.query('SELECT count(*) FROM reservations WHERE idempotency_key=$1',[f.key('same')])).rows[0].count,'1');
  } finally { await blocker.query('ROLLBACK'); blocker.release(); if (requests) await requests; }
});

test('a waiter claims an idempotency key after the original transaction rolls back', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:1}]);
  const cart = normalizeCart({lines:[line(f,'A',1)]},f.key('rollback'));
  const client = await pool.connect();
  let pending;
  try {
    await client.query('BEGIN');
    await client.query("INSERT INTO idempotency_records(operation,key,fingerprint) VALUES ('reservations',$1,$2)",[cart.key,cart.fingerprint]);
    pending = post(urls[1],cart.key,cart.lines);
    await waitForBlocked();
    await client.query('ROLLBACK');
    assert.equal((await pending).status,201);
  } finally { await client.query('ROLLBACK'); client.release(); if (pending) await pending; }
});

test('stale plan retries and falls back to another eligible node', async () => {
  const f = await fixture(pool,[{node:'N1',sku:'A',stock:1},{node:'N2',sku:'A',stock:1}]);
  const client = await pool.connect();
  let pending;
  try {
    await client.query('BEGIN');
    await client.query('UPDATE inventory SET available=0,initial=0 WHERE node_id=$1',[f.node('N1')]);
    // The request's snapshot sees the old committed unit and selects N1, then waits.
    pending = post(urls[0],f.key('stale'),[line(f,'A',1)]);
    await waitForBlocked();
    await client.query('COMMIT');
    const result = await pending;
    assert.equal(result.status,201);
    assert.equal(result.body.lines[0].nodeId,f.node('N2'));
  } finally { await client.query('ROLLBACK'); client.release(); if (pending) await pending; }
});

test('exhausted stale-plan budget is retryable and stores no business failure', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:0}]);
  // Force an outdated planning snapshot while all transaction work uses real PostgreSQL.
  const stalePool = {
    query: async () => ({rows:[{node_id:f.node('N'),sku_id:f.sku('A'),available:1,safety_stock:0}]}),
    connect: () => pool.connect()
  };
  await assert.rejects(reserve(stalePool,normalizeCart({lines:[line(f,'A',1)]},f.key('busy'))),
    error => error.status===503 && error.code==='RESERVATION_BUSY');
  assert.equal((await pool.query('SELECT count(*) FROM idempotency_records WHERE key=$1',[f.key('busy')])).rows[0].count,'0');
});

test('stored OUT_OF_STOCK replays after fixture gains capacity', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:0}]);
  const first = await post(urls[0],f.key('failed'),[line(f,'A',1)]);
  assert.equal(first.status,409);
  await pool.query('UPDATE inventory SET initial=2,available=2 WHERE node_id=$1',[f.node('N')]);
  assert.deepEqual(await post(urls[1],f.key('failed'),[line(f,'A',1)]),first);
  assert.equal((await inventorySnapshot(pool,f))[0].reserved,0);
});

test('database enforces stock checks and unique committed holds', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:3,safety:2}]);
  for (const sql of [
    'UPDATE inventory SET available=1,reserved=2 WHERE node_id=$1',
    'UPDATE inventory SET reserved=-1,available=4 WHERE node_id=$1',
    'UPDATE inventory SET available=4 WHERE node_id=$1'
  ]) await assert.rejects(pool.query(sql,[f.node('N')]), error=>error.code==='23514');
  const hold = await post(urls[0],f.key('unique'),[line(f,'A',1)]);
  assert.equal(hold.status,201);
  await assert.rejects(pool.query(
    "INSERT INTO reservations(id,idempotency_key,state) VALUES (gen_random_uuid(),$1,'HELD')",[f.key('unique')]),error=>error.code==='23505');
});

test('expiry uses database five-minute deadlines and releases once without API traffic', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:8}]);
  const expired = await post(urls[0],f.key('expired'),[line(f,'A',2)]);
  const active = await post(urls[1],f.key('active'),[line(f,'A',3)]);
  assert.equal(expired.status,201);
  assert.equal(active.status,201);
  const deadline = (await pool.query(
    'SELECT extract(epoch FROM expires_at-created_at)::float AS ttl, extract(epoch FROM expires_at-clock_timestamp())::float AS remaining FROM reservations WHERE id=$1',
    [expired.body.reservationId])).rows[0];
  assert.ok(deadline.ttl >= 299.9 && deadline.ttl <= 300.1);
  assert.ok(deadline.remaining > 290 && deadline.remaining <= 300);
  await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[expired.body.reservationId]);
  // Poll only PostgreSQL: the release cannot be caused by an API request.
  await poll(async () => (await pool.query('SELECT state FROM reservations WHERE id=$1',[expired.body.reservationId])).rows[0].state==='EXPIRED');
  const restored = await inventorySnapshot(pool,f);
  assert.equal(restored[0].available,5);
  assert.equal(restored[0].reserved,3);
  // Wait through multiple periodic sweeps and check the unexpired hold as well.
  await new Promise(resolve=>setTimeout(resolve,2200));
  assert.deepEqual(await inventorySnapshot(pool,f),restored);
  assert.equal((await pool.query('SELECT state FROM reservations WHERE id=$1',[active.body.reservationId])).rows[0].state,'HELD');
  assert.deepEqual(await post(urls[1],f.key('expired'),[line(f,'A',2)]),expired);
  assert.deepEqual(await inventorySnapshot(pool,f),restored);
});

test('surviving replicas release a hold after its creating process is killed', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:2}]);
  // This controlled replica runs the same server entry point; no Docker socket is required.
  const creator = await startReplica();
  try {
    const held = await post(creator.url,f.key('creator'),[line(f,'A',2)]);
    assert.equal(held.status,201);
    await stopReplica(creator,'SIGKILL');
    await pool.query("UPDATE reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[held.body.reservationId]);
    await poll(async () => (await pool.query('SELECT state FROM reservations WHERE id=$1',[held.body.reservationId])).rows[0].state==='EXPIRED');
    assert.deepEqual((await inventorySnapshot(pool,f)).map(r=>[r.available,r.reserved]),[[2,0]]);
    const restarted = await startReplica();
    try {
      assert.deepEqual(await post(restarted.url,f.key('creator'),[line(f,'A',2)]),held);
      assert.equal((await inventorySnapshot(pool,f))[0].reserved,0);
    } finally { await stopReplica(restarted); }
  } finally { await stopReplica(creator); }
});

test('invariant checker exits nonzero and identifies a corrupt node/SKU', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:2}]);
  try {
    // Conservation remains valid; only the held-lines cross-check can detect this fault.
    await pool.query('UPDATE inventory SET available=1,reserved=1 WHERE node_id=$1',[f.node('N')]);
    const failures = await checkInvariants(pool);
    assert.ok(failures.some(r=>r.node_id===f.node('N') && r.sku_id===f.sku('A')));
    const child = spawn(process.execPath,['harness/check.js'],{env:process.env,stdio:['ignore','pipe','pipe']});
    let output = '';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stderr.on('data',chunk=>{output+=chunk;});
    const [code] = await once(child,'exit');
    assert.equal(code,1);
    assert.ok(output.includes(f.node('N')) && output.includes(f.sku('A')));
  } finally {
    await pool.query('UPDATE inventory SET available=2,reserved=0 WHERE node_id=$1',[f.node('N')]);
  }
});

test('a shortage snapshot is rechecked after a blocked replenishment commits', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:0}]);
  const client = await pool.connect();
  let pending;
  try {
    await client.query('BEGIN');
    await client.query('UPDATE inventory SET initial=1,available=1 WHERE node_id=$1',[f.node('N')]);
    pending = post(urls[0],f.key('replenished'),[line(f,'A',1)]);
    await waitForBlocked();
    await client.query('COMMIT');
    assert.equal((await pending).status,201);
  } finally { await client.query('ROLLBACK'); client.release(); if (pending) await pending; }
});

test('failure after a stock write rolls back the whole cart and leaves its key claimable', async () => {
  const f = await fixture(pool,[{node:'N',sku:'A',stock:2}]);
  const initial = await inventorySnapshot(pool,f);
  const injected = new Error('Injected line write failure');
  const faultyPool = {
    query: (...args) => pool.query(...args),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (sql,params) => sql.startsWith('INSERT INTO reservation_lines') ? Promise.reject(injected) : client.query(sql,params),
        release: broken => client.release(broken)
      };
    }
  };
  const cart = normalizeCart({lines:[line(f,'A',1)]},f.key('fault'));
  await assert.rejects(reserve(faultyPool,cart),error=>error===injected);
  assert.deepEqual(await inventorySnapshot(pool,f),initial);
  assert.equal((await pool.query('SELECT count(*) FROM reservations WHERE idempotency_key=$1',[cart.key])).rows[0].count,'0');
  assert.equal((await post(urls[1],cart.key,cart.lines)).status,201);
});
