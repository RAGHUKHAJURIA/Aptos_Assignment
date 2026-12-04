import { randomUUID, createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createPool, transaction } from '../src/config/database.js';
import { requireTestDatabase, poll } from './fixtures.js';
import { startReplica, stopReplica, runNode } from './processes.js';
import { checkInvariants } from './invariants.js';
import { comparePlanners } from './compare.js';

const SEED = 41329;
const SHOPPERS = 5000;
const CHECKOUT_CALLS = 5000;
const REPLAY_KEYS = 500;
const RESERVATION_CONCURRENCY = 40;
const CHECKOUT_CONCURRENCY = 64;
const REPLAY_CONCURRENCY = 40;
const CLEANUP_MS = 360000;
const reportDirectory = process.env.RESULTS_DIR || 'verification';
const shutdownSignal=new AbortController();

function random(seed) {
  let state=seed>>>0;
  return () => { state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)/4294967296; };
}
const choose=(rng,n)=>Math.floor(rng()*n);
function shuffled(items,rng) {
  const copy=[...items];
  for(let i=copy.length-1;i>0;i--) {const j=choose(rng,i+1);[copy[i],copy[j]]=[copy[j],copy[i]];}
  return copy;
}
const sku=n=>'SKU-'+String(n).padStart(2,'0');
const nodes=[['LOAD-S1',5,6,2],['LOAD-S2',25,10,2],['LOAD-W1',10,8,2],['LOAD-W2',40,8,2]];
function cartFor(rng) {
  const wanted=1+choose(rng,3), chosen=new Set();
  while(chosen.size<wanted) chosen.add(sku(rng()<0.65?choose(rng,10):10+choose(rng,40)));
  return {lines:[...chosen].sort().map(skuId=>({skuId,quantity:1+choose(rng,3)}))};
}
async function seedStock(pool) {
  await requireTestDatabase(pool);
  await transaction(pool,async client=>{
    for(const [nodeId,distanceKm] of nodes) {
      await client.query('INSERT INTO fulfilment_nodes(id) VALUES ($1)',[nodeId]);
      await client.query("INSERT INTO node_distances(destination_id,node_id,distance_km) VALUES ('DEFAULT',$1,$2)",[nodeId,distanceKm]);
    }
    for(let n=0;n<50;n++) {
      const id=sku(n);
      await client.query('INSERT INTO skus(id) VALUES ($1)',[id]);
      for(const [nodeId,,initial,safety] of nodes)
        await client.query(`INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock)
          VALUES ($1,$2,$3,$3,$4)`,[nodeId,id,initial,safety]);
    }
  });
  const rows=(await pool.query('SELECT node_id,sku_id,initial,safety_stock FROM inventory ORDER BY node_id,sku_id')).rows;
  const sellable=rows.reduce((sum,row)=>sum+row.initial-row.safety_stock,0);
  if(rows.length!==200 || sellable!==1200) throw new Error(`Seed mismatch: ${rows.length} rows, ${sellable} sellable units`);
  return {rows:rows.map(row=>({nodeId:row.node_id,skuId:row.sku_id,initial:row.initial,
    safetyStock:row.safety_stock,sellable:row.initial-row.safety_stock})),sellable};
}
async function runRequiredRegressions() {
  const child=spawn(process.execPath,['harness/verify.js'],{env:process.env,stdio:['ignore','pipe','pipe']});
  let output='';
  for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{
    const text=chunk.toString();output+=text;
    (stream===child.stdout?process.stdout:process.stderr).write(chunk);
  });
  const [code]=await once(child,'exit');
  const tests=Number(/# tests (\d+)/.exec(output)?.[1]);
  const skipped=Number(/# skipped (\d+)/.exec(output)?.[1]);
  const failed=Number(/# fail (\d+)/.exec(output)?.[1]);
  if(code!==0 || tests!==48 || skipped!==0 || failed!==0)
    throw new Error(`Required regressions incomplete: exit=${code}, tests=${tests}, skipped=${skipped}, failed=${failed}`);
  return {tests,skipped,failed};
}
async function runLimited(items,limit,work) {
  const results=Array(items.length);let cursor=0,active=0,peak=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(cursor<items.length) {
      const index=cursor++;active++;peak=Math.max(peak,active);
      try { results[index]=await work(items[index],index); }
      catch(error) { results[index]={unresolved:error.message}; }
      finally { active--; }
    }
  }));
  return {results,peak};
}
const count=(items,field)=>items.reduce((result,item)=>{
  const key=field(item);result[key]=(result[key]??0)+1;return result;
},{});
function percentiles(items) {
  const sorted=[...items].sort((a,b)=>a-b);
  const at=p=>sorted.length?Math.round(sorted[Math.ceil(p*sorted.length)-1]):null;
  return {p50:at(.5),p95:at(.95),p99:at(.99),max:sorted.at(-1)??null};
}
async function post(url,path,key,body) {
  const response=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},
    body:JSON.stringify(body),signal:AbortSignal.any([AbortSignal.timeout(30000),shutdownSignal.signal])});
  return {status:response.status,body:await response.json()};
}
async function requestWithRecovery(target,path,key,body,survivor,metrics) {
  const started=performance.now();let firstError;
  for(let attempt=0;attempt<6;attempt++) {
    if(shutdownSignal.signal.aborted) return {unresolved:'Acceptance run stopped after a prior failure'};
    if(attempt) { metrics.retryCalls++;await delay(Math.min(1000,100*2**(attempt-1))); }
    try {
      const response=await post(attempt?survivor():target,path,key,body);
      if(response.status===201 || response.status===409)
        return {...response,latencyMs:performance.now()-started,attempts:attempt+1,firstError};
      firstError=`HTTP ${response.status} ${response.body?.error?.code??''}`;
      metrics.transientStatuses[firstError]=(metrics.transientStatuses[firstError]??0)+1;
    } catch(error) {firstError=error.message;metrics.transportFailures++;}
  }
  return {unresolved:firstError,latencyMs:performance.now()-started,attempts:6};
}
async function durableDigest(pool) {
  return transaction(pool,async client=>{
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const tables=[['inventory','node_id,sku_id'],['reservations','id'],['reservation_lines','reservation_id,node_id,sku_id'],
      ['orders','id'],['shipment_lines','order_id,node_id,sku_id'],['idempotency_records','operation,key'],
      ['mock_provider.charges','id'],['mock_provider.charge_effects','charge_id'],['mock_provider.refunds','id']];
    const data=[];
    for(const [table,order] of tables) data.push([table,(await client.query(`SELECT * FROM ${table} ORDER BY ${order}`)).rows]);
    return createHash('sha256').update(JSON.stringify(data)).digest('hex');
  });
}
function sampleKeys(records,rng) {
  const groups=new Map();
  for(const record of records) {
    const label=record.operation+':'+record.result.status;
    if(!groups.has(label)) groups.set(label,[]);
    groups.get(label).push(record);
  }
  for(const [label,group] of groups) groups.set(label,shuffled(group,rng));
  const sample=[];
  // Reserve space for both endpoint and outcome classes before filling randomly.
  for(const label of ['checkout:201','checkout:409','reservations:201','reservations:409'])
    sample.push(...(groups.get(label)??[]).splice(0,Math.min(100,groups.get(label)?.length??0)));
  const remaining=shuffled([...groups.values()].flat(),rng);
  sample.push(...remaining.slice(0,REPLAY_KEYS-sample.length));
  if(sample.length!==REPLAY_KEYS || new Set(sample.map(r=>r.operation+':'+r.key)).size!==REPLAY_KEYS)
    throw new Error(`Only ${sample.length} distinct completed keys available for replay`);
  return sample;
}
async function failureDiagnostics(pool) {
  const rows=(await pool.query(`SELECT r.id,r.state,r.expires_at,clock_timestamp()-r.created_at AS age,
    o.state AS order_state,o.lease_until,o.last_reason FROM reservations r
    LEFT JOIN orders o ON o.reservation_id=r.id WHERE r.state IN ('HELD','CHECKOUT_PENDING')
    ORDER BY r.created_at LIMIT 30`)).rows;
  return rows;
}

const admin=createPool();
const databaseName='aptos_phase1_test_load'+randomUUID().replaceAll('-','');
const loadUrl=new URL(process.env.DATABASE_URL);loadUrl.pathname='/'+databaseName;
const loadEnv={...process.env,DATABASE_URL:loadUrl.href,PROVIDER_DATABASE_URL:loadUrl.href,
  PHASE1_TEST:'1',CHECKOUT_TEST_HOOKS:'1'};
delete loadEnv.API_URLS;delete loadEnv.PAYMENT_URL;
const pool=createPool(loadUrl.href);
const replicas=[];let provider,created=false,succeeded=false,checkoutRunPromise;
const report={seed:SEED,settings:{shoppers:SHOPPERS,checkoutCalls:CHECKOUT_CALLS,replayKeys:REPLAY_KEYS,
  reservationConcurrency:RESERVATION_CONCURRENCY,checkoutConcurrency:CHECKOUT_CONCURRENCY,
  replayConcurrency:REPLAY_CONCURRENCY,cleanupMs:CLEANUP_MS},databaseName};
const ledger={reservations:[],checkouts:[]};
try {
  await requireTestDatabase(admin);
  console.log('Running Phase 1-3 regression suite before full workload');
  report.regressions=await runRequiredRegressions();
  await admin.query('CREATE DATABASE "'+databaseName+'"');created=true;
  await runNode(['src/migrate.js'],loadEnv);
  provider=await startReplica({script:'harness/payment-provider.js',env:{...loadEnv,MOCK_TEST_CONTROLS:'1'}});
  loadEnv.PAYMENT_URL=provider.url;
  replicas.push(await startReplica({env:{...loadEnv,REPLICA_ID:'load-left'}}));
  replicas.push(await startReplica({env:{...loadEnv,REPLICA_ID:'load-right'}}));
  const initial=await seedStock(pool);
  report.initialInventory=initial;
  const urls=replicas.map(r=>r.url),rng=random(SEED),started=performance.now();
  report.timeline={reservationsStartedAt:new Date().toISOString()};
  const shoppers=Array.from({length:SHOPPERS},(_,i)=>({key:`load-reservation-${SEED}-${i}`,
    body:cartFor(rng),replica:i%2}));
  const reservationMetrics={retryCalls:0,transportFailures:0,transientStatuses:{}};
  const reservationRun=await runLimited(shoppers,RESERVATION_CONCURRENCY,async item=>{
    const result=await requestWithRecovery(urls[item.replica],'/reservations',item.key,item.body,
      ()=>urls[item.replica],reservationMetrics);
    return {...item,result};
  });
  report.timeline.reservationsEndedAt=new Date().toISOString();
  const reservations=reservationRun.results;
  if(reservations.some(r=>r.unresolved || r.result?.unresolved)) throw new Error('Unresolved reservation request');
  report.reservations={requests:SHOPPERS,peakConcurrency:reservationRun.peak,
    perReplica:count(reservations,r=>r.replica),outcomes:count(reservations,r=>`${r.result.status}:${r.result.body?.error?.code??'HELD'}`),
    retries:reservationMetrics,latencyMs:percentiles(reservations.map(r=>r.result.latencyMs))};
  ledger.reservations=reservations.map(r=>({operation:'reservations',key:r.key,body:r.body,
    replica:r.replica,result:{status:r.result.status,body:r.result.body}}));
  const held=reservations.filter(r=>r.result.status===201);
  if(held.length<10) throw new Error(`Only ${held.length} holds were created`);
  const abandoned=held.filter((_,i)=>i>=3 && i%10===9);
  const abandonedIds=new Set(abandoned.map(r=>r.result.body.reservationId));
  const active=held.filter(r=>!abandonedIds.has(r.result.body.reservationId));
  const gateReservation=active[0].result.body.reservationId;
  for(const [index,mode] of ['approve','timeout_charge','timeout_no_charge'].entries())
    await pool.query('INSERT INTO mock_provider.test_controls(reservation_id,mode) VALUES ($1,$2)',
      [active[index].result.body.reservationId,mode]);
  await pool.query('INSERT INTO mock_provider.worker_gates(reservation_id) VALUES ($1)',[gateReservation]);
  const operations=active.map((r,i)=>({key:`load-checkout-${SEED}-${i}`,
    body:{reservationId:r.result.body.reservationId},originalReservation:r,replica:i%2}));
  const calls=Array.from({length:CHECKOUT_CALLS},(_,i)=>({operation:operations[i%operations.length],
    duplicate:i>=operations.length}));
  if(calls.length!==5000 || operations.length===0 || calls.filter(c=>c.duplicate).length!==5000-operations.length)
    throw new Error('Checkout call composition does not match the assessment settings');
  // Put every distinct checkout into the wave before cycling through duplicate keys.
  let killed=false,survivorIndex=null,startedCalls=0;
  const initialByReplica=[0,0],beforeKill=[0,0];
  const checkoutMetrics={retryCalls:0,transportFailures:0,transientStatuses:{}};
  const checkoutStarted=performance.now();
  report.timeline.checkoutStartedAt=new Date().toISOString();
  checkoutRunPromise=runLimited(calls,CHECKOUT_CONCURRENCY,async ({operation,duplicate},index)=>{
    const replica=killed?survivorIndex:index%2;
    initialByReplica[replica]++;if(!killed) beforeKill[replica]++;
    startedCalls++;
    const result=await requestWithRecovery(urls[replica],'/checkout',operation.key,operation.body,
      ()=>urls[killed?survivorIndex:replica],checkoutMetrics);
    return {operation,duplicate,replica,result};
  });
  const gate=await poll(async()=>{
    const row=(await pool.query('SELECT * FROM mock_provider.worker_gates WHERE reservation_id=$1 AND reached',[gateReservation])).rows[0];
    return row && startedCalls>=20?row:null;
  },{timeoutMs:45000,intervalMs:25});
  const before=(await pool.query(`SELECT o.id,o.state,o.charge_id,o.claim_token,o.claimed_by,
    (SELECT count(*)::int FROM mock_provider.charge_effects e WHERE e.charge_id=o.charge_id) AS effects
    FROM orders o WHERE o.reservation_id=$1`,[gateReservation])).rows[0];
  if(before?.state!=='PAYMENT_PENDING' || before.claim_token!==gate.claim_token || before.effects!==1)
    throw new Error('Crash gate did not prove provider commit before local commit');
  const owner=gate.replica==='load-left'?0:gate.replica==='load-right'?1:-1;
  if(owner<0) throw new Error('Crash gate owner is not one of the two replicas');
  survivorIndex=1-owner;
  await stopReplica(replicas[owner],'SIGKILL');
  if(replicas[owner].child.signalCode!=='SIGKILL') throw new Error('Owner did not exit with SIGKILL');
  killed=true;
  const killedAt=Date.now();
  report.timeline.killedAt=new Date(killedAt).toISOString();
  if(Date.parse(report.timeline.reservationsEndedAt)>=killedAt)
    throw new Error('Hold creation did not end before the six-minute kill clock');
  if(!(await fetch(provider.url+'/ready',{signal:AbortSignal.timeout(1000)})).ok ||
     !(await fetch(urls[survivorIndex]+'/ready',{signal:AbortSignal.timeout(1000)})).ok)
    throw new Error('Provider or surviving replica unavailable after kill');
  report.crash={gate,before,owner:gate.replica,survivor:survivorIndex?'load-right':'load-left',
    killedAt:new Date(killedAt).toISOString(),checkoutCallsStartedAtKill:startedCalls,
    signal:replicas[owner].child.signalCode};
  console.log('LOAD CRASH PROOF '+JSON.stringify(report.crash));
  const checkoutRun=await checkoutRunPromise;
  report.timeline.checkoutEndedAt=new Date().toISOString();
  if(beforeKill[0]===0 || beforeKill[1]===0 || checkoutRun.peak<2 ||
     initialByReplica[0]+initialByReplica[1]!==CHECKOUT_CALLS)
    throw new Error('Both replicas did not receive the configured concurrent checkout wave');
  const checkoutCalls=checkoutRun.results;
  const unresolved=checkoutCalls.filter(r=>r.unresolved || r.result?.unresolved);
  if(unresolved.length) throw new Error(`${unresolved.length} checkout calls unresolved: ${JSON.stringify(unresolved.slice(0,3))}`);
  const byKey=new Map();
  for(const call of checkoutCalls) {
    const prior=byKey.get(call.operation.key);
    if(prior && (prior.result.status!==call.result.status || !isDeepStrictEqual(prior.result.body,call.result.body)))
      throw new Error(`Initial same-key mismatch: ${call.operation.key}`);
    if(!prior) byKey.set(call.operation.key,call);
  }
  report.checkout={initialHttpCalls:CHECKOUT_CALLS,validHoldOriginals:operations.length,
    sameKeyDuplicates:CHECKOUT_CALLS-operations.length,expiredOrMissingFixtureCalls:0,
    peakConcurrency:checkoutRun.peak,perReplica:initialByReplica,
    beforeKillPerReplica:beforeKill,
    outcomes:count(checkoutCalls,r=>`${r.result.status}:${r.result.body?.error?.code??'CONFIRMED'}`),
    distinctOutcomes:count([...byKey.values()],r=>`${r.result.status}:${r.result.body?.error?.code??'CONFIRMED'}`),
    retries:checkoutMetrics,latencyMs:percentiles(checkoutCalls.map(r=>r.result.latencyMs)),
    durationMs:Math.round(performance.now()-checkoutStarted),
    workloadSinceReservationStartMs:Math.round(performance.now()-started),unresolved:0};
  ledger.checkouts=[...byKey.values()].map(r=>({operation:'checkout',key:r.operation.key,body:r.operation.body,
    replica:r.replica,result:{status:r.result.status,body:r.result.body}}));
  const recovered=await poll(async()=>{
    const row=(await pool.query(`SELECT o.id,o.state,o.charge_id,c.submissions,
      (SELECT count(*)::int FROM orders x WHERE x.reservation_id=o.reservation_id) AS orders,
      (SELECT count(*)::int FROM mock_provider.charge_effects e WHERE e.charge_id=o.charge_id) AS effects,
      (SELECT sum(quantity)::int FROM shipment_lines s WHERE s.order_id=o.id) AS shipped
      FROM orders o JOIN mock_provider.charges c ON c.id=o.charge_id WHERE o.reservation_id=$1`,
      [gateReservation])).rows[0];
    return row?.state==='CONFIRMED'?row:null;
  },{timeoutMs:30000});
  const heldQuantity=active[0].result.body.lines.reduce((sum,line)=>sum+line.quantity,0);
  if(recovered.orders!==1 || recovered.effects!==1 || recovered.shipped!==heldQuantity || recovered.submissions<2)
    throw new Error('Crash recovery duplicated or lost a payment, order, or unit');
  report.crash.recovered=recovered;
  const originalGate=byKey.get(operations[0].key);
  const gateReplay=await post(urls[survivorIndex],'/checkout',operations[0].key,operations[0].body);
  if(gateReplay.status!==originalGate.result.status || !isDeepStrictEqual(gateReplay.body,originalGate.result.body))
    throw new Error('Crash-key replay mismatch');
  report.crash.originalKeyReplay=true;
  console.log('LOAD CHECKOUT '+JSON.stringify(report.checkout));
  // All hold creation ended before the kill. Keep the survivor alone through this deadline.
  while(Date.now()<killedAt+CLEANUP_MS) {
    await delay(Math.min(30000,killedAt+CLEANUP_MS-Date.now()));
    const reserved=Number((await pool.query('SELECT COALESCE(sum(reserved),0) AS units FROM inventory')).rows[0].units);
    console.log('CLEANUP PROGRESS '+JSON.stringify({secondsSinceKill:Math.round((Date.now()-killedAt)/1000),reserved}));
  }
  const reserved=Number((await pool.query('SELECT COALESCE(sum(reserved),0) AS units FROM inventory')).rows[0].units);
  const open=Number((await pool.query("SELECT count(*) AS total FROM orders WHERE state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING')")).rows[0].total);
  report.cleanup={secondsSinceKill:(Date.now()-killedAt)/1000,reserved,openOrders:open,
    abandonedHolds:abandoned.length,holdCreationEndedBeforeKill:true};
  report.timeline.cleanupCheckedAt=new Date().toISOString();
  if(reserved || open) throw new Error(`Six-minute cleanup failed: ${JSON.stringify(await failureDiagnostics(pool))}`);
  const failures=await checkInvariants(pool);
  if(failures.length) throw new Error('Six-minute invariants failed: '+JSON.stringify(failures.slice(0,20)));
  replicas[owner]=await startReplica({env:{...loadEnv,REPLICA_ID:gate.replica+'-restarted'}});
  urls[owner]=replicas[owner].url;
  const keys=sampleKeys([...ledger.reservations,...ledger.checkouts],random(SEED+1));
  const beforeDigest=await durableDigest(pool);
  const replayMetrics={retryCalls:0,transportFailures:0,transientStatuses:{}};
  const replayRun=await runLimited(keys,REPLAY_CONCURRENCY,async record=>{
    const target=urls[1-record.replica];
    const result=await requestWithRecovery(target,'/'+record.operation,record.key,record.body,
      ()=>target,replayMetrics);
    return {record,result};
  });
  const mismatches=replayRun.results.filter(r=>r.unresolved || r.result?.unresolved ||
    r.result.status!==r.record.result.status || !isDeepStrictEqual(r.result.body,r.record.result.body));
  const afterDigest=await durableDigest(pool);
  report.replay={keys:keys.length,classes:count(keys,r=>`${r.operation}:${r.result.status}:${r.result.body?.error?.code??'SUCCESS'}`),
    peakConcurrency:replayRun.peak,mismatches:mismatches.length,
    mismatchKeys:mismatches.slice(0,10).map(r=>r.record?.key),retries:replayMetrics,
    durableStateUnchanged:beforeDigest===afterDigest};
  if(mismatches.length || beforeDigest!==afterDigest) throw new Error('Replay changed a result or durable state');
  const finalFailures=await checkInvariants(pool);
  if(finalFailures.length) throw new Error('Final invariants failed: '+JSON.stringify(finalFailures.slice(0,20)));
  report.benchmark=comparePlanners();
  if(report.benchmark.optimized.splitRate>report.benchmark.greedy.splitRate)
    throw new Error('Allocation split rate exceeded greedy baseline');
  report.final={invariants:'PASS',durationSeconds:Math.round((performance.now()-started)/1000)};
  succeeded=true;
  console.log('ACCEPTANCE RESULT '+JSON.stringify({...report,initialInventory:{rows:initial.rows.length,sellable:initial.sellable}}));
} catch(error) {
  shutdownSignal.abort();
  report.error=error.stack||error.message;
  console.error('ACCEPTANCE FAILED',report.error);
  if(created) {try {console.error('ACTIVE HOLD DIAGNOSTICS',JSON.stringify(await failureDiagnostics(pool)));} catch(e){console.error('Diagnostics failed',e.message);} }
  process.exitCode=1;
} finally {
  if(!succeeded && checkoutRunPromise) await checkoutRunPromise;
  await mkdir(reportDirectory,{recursive:true});
  await writeFile(reportDirectory+'/acceptance-results.json',JSON.stringify(report,null,2));
  await writeFile(reportDirectory+'/operation-ledger.json',JSON.stringify(ledger));
  await Promise.all(replicas.map(r=>stopReplica(r,succeeded?'SIGTERM':'SIGKILL').catch(e=>console.error('Stop failed',e.message))));
  if(provider) await stopReplica(provider);
  await pool.end();
  if(created && succeeded && /^aptos_phase1_test_load[a-f0-9]{32}$/.test(databaseName))
    await admin.query('DROP DATABASE "'+databaseName+'"');
  await admin.end();
}
