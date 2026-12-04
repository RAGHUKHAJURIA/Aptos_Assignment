import express from 'express';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createPool, transaction } from '../src/config/database.js';
import { requireTestDatabase } from './fixtures.js';

const pool=createPool(process.env.PROVIDER_DATABASE_URL || process.env.DATABASE_URL);
const controls=process.env.MOCK_TEST_CONTROLS==='1';
if (controls) await requireTestDatabase(pool);
await transaction(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock(710002)');
  await client.query(await readFile(new URL('./provider-schema.sql',import.meta.url),'utf8'));
  if (controls) await client.query(await readFile(new URL('./test-controls.sql',import.meta.url),'utf8'));
});
const app=express();
app.use(express.json({limit:'8kb'}));
const uuid=value=>typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const amount=value=>typeof value==='string' && /^[1-9][0-9]{0,15}$/.test(value);
async function control(client,reservationId) {
  return controls ? (await client.query('SELECT * FROM mock_provider.test_controls WHERE reservation_id=$1',[reservationId])).rows[0] : null;
}
app.get('/ready',async(req,res)=>{
  try { await pool.query('SELECT 1'); res.json({ready:true}); }
  catch { res.status(503).json({ready:false}); }
});
app.post('/charges/:id',async(req,res)=>{
  const {orderId,reservationId,amount:cents,currency}=req.body || {};
  if (!uuid(req.params.id)||!uuid(orderId)||!uuid(reservationId)||!amount(cents)||currency!=='USD') return res.status(400).json({error:'INVALID_CHARGE'});
  const result=await transaction(pool,async client=>{
    let row=(await client.query('SELECT * FROM mock_provider.charges WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    let created=false;
    if (!row) {
      const fixture=await control(client,reservationId);
      const roll=randomInt(100);
      const mode=fixture?.mode || (roll<15?'decline':roll<20?(randomInt(2)?'timeout_charge':'timeout_no_charge'):'approve');
      const outcome=mode==='decline'?'DECLINED':mode==='timeout_no_charge'?'NO_CHARGE':'APPROVED';
      const inserted=await client.query(`INSERT INTO mock_provider.charges(id,order_id,reservation_id,amount,currency,outcome,ambiguous)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *`,[req.params.id,orderId,reservationId,cents,currency,outcome,mode.startsWith('timeout')]);
      created=!!inserted.rowCount;
      // Concurrent first submissions use only the winning insert's persisted choice.
      row=inserted.rows[0] || (await client.query('SELECT * FROM mock_provider.charges WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    }
    if (!row || row.order_id!==orderId.toLowerCase() || row.reservation_id!==reservationId.toLowerCase() || row.amount!==cents || row.currency!==currency)
      return {conflict:true};
    if (!created) await client.query('UPDATE mock_provider.charges SET submissions=submissions+1 WHERE id=$1',[row.id]);
    if (row.outcome==='APPROVED') await client.query('INSERT INTO mock_provider.charge_effects VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[row.id,row.order_id,row.amount]);
    return {status:row.outcome,drop:created && row.ambiguous};
  });
  // Commit precedes losing the response: the application's transaction cannot undo it.
  if (result.conflict) return res.status(409).json({error:'ID_REUSE'});
  if (result.drop) {
    // The client times out at 1.5s; this finite 2s response delay models ambiguity
    // after an independently committed charge or definitive no-charge decision.
    setTimeout(()=>{if (!res.destroyed) res.status(504).json({error:'TIMEOUT'});},2000).unref();
    return;
  }
  res.json({status:result.status});
});
app.get('/charges/:id',async(req,res)=>{
  if (!uuid(req.params.id)) return res.status(400).json({error:'INVALID_ID'});
  const result=await transaction(pool,async client=>{
    const row=(await client.query('SELECT * FROM mock_provider.charges WHERE id=$1',[req.params.id])).rows[0];
    if (!row) return {status:'MISSING'}; // Absence is explicitly NOT a definitive no-charge result.
    const fixture=await control(client,row.reservation_id);
    if (fixture?.lookup_errors>0) {
      await client.query('UPDATE mock_provider.test_controls SET lookup_errors=lookup_errors-1 WHERE reservation_id=$1',[row.reservation_id]);
      return {error:true};
    }
    return {status:fixture?.missing?'MISSING':fixture?.pending?'PENDING':row.outcome};
  });
  res.status(result.error?503:result.status==='MISSING'?404:200).json(result);
});
app.post('/refunds/:id',async(req,res)=>{
  const {chargeId,amount:cents}=req.body || {};
  if (!uuid(req.params.id)||!uuid(chargeId)||!amount(cents)) return res.status(400).json({error:'INVALID_REFUND'});
  const result=await transaction(pool,async client=>{
    const charge=(await client.query("SELECT * FROM mock_provider.charges WHERE id=$1 AND outcome='APPROVED'",[chargeId])).rows[0];
    if (!charge || charge.amount!==cents) return {conflict:true};
    const inserted=await client.query('INSERT INTO mock_provider.refunds(id,charge_id,amount) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING *',[req.params.id,chargeId,cents]);
    const row=inserted.rows[0] || (await client.query('SELECT * FROM mock_provider.refunds WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
    if (!row || row.charge_id!==chargeId.toLowerCase() || row.amount!==cents) return {conflict:true};
    if (!inserted.rowCount) await client.query('UPDATE mock_provider.refunds SET submissions=submissions+1 WHERE id=$1',[row.id]);
    return {drop:!!inserted.rowCount && (await control(client,charge.reservation_id))?.lose_refund_response};
  });
  if (result.conflict) return res.status(409).json({error:'ID_REUSE'});
  if (result.drop) return req.socket.destroy();
  res.json({status:'REFUNDED'});
});
app.get('/refunds/:id',async(req,res)=>{
  if (!uuid(req.params.id)) return res.status(400).json({error:'INVALID_ID'});
  const row=(await pool.query('SELECT 1 FROM mock_provider.refunds WHERE id=$1',[req.params.id])).rowCount;
  res.status(row?200:404).json({status:row?'REFUNDED':'MISSING'});
});
app.use((error,req,res,next)=>{
  console.error('Provider failed',{message:error.message});
  res.status(503).json({error:'PROVIDER_UNAVAILABLE'});
});
const server=app.listen(Number(process.env.PORT || 4000),'0.0.0.0',()=>console.log('API listening',server.address().port));
let stopping;
function stop() { stopping ??= new Promise(resolve=>server.close(resolve)).then(()=>pool.end()); }
process.on('SIGTERM',stop); process.on('SIGINT',stop);
