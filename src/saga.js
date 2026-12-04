import { randomUUID } from 'node:crypto';
import { transaction } from './db.js';
import { failure } from './checkout.js';

export async function claimWork(pool, replica, leaseMs) {
  return transaction(pool, async client => {
    // Claim one row per free worker slot, never lease a queue larger than capacity.
    const row = (await client.query(`SELECT * FROM orders WHERE state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING')
      AND due_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<=clock_timestamp())
      ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
    if (!row) return null;
    return (await client.query(`UPDATE orders SET claim_token=$2,claimed_by=$3,
      lease_until=clock_timestamp()+$4*interval '1 millisecond',attempts=attempts+1 WHERE id=$1 RETURNING *`,
      [row.id,randomUUID(),replica,leaseMs])).rows[0];
  });
}

async function lockedLines(client, order) {
  const hold = (await client.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE',[order.reservation_id])).rows[0];
  if (hold.state !== 'CHECKOUT_PENDING') throw new Error('Checkout lost reservation ownership');
  const lines = (await client.query('SELECT * FROM reservation_lines WHERE reservation_id=$1 ORDER BY node_id,sku_id',[hold.id])).rows;
  if (!lines.length) throw new Error('Reservation has no lines');
  for (const line of lines) {
    const stock = (await client.query(`SELECT i.reserved,n.fulfilment_enabled FROM inventory i JOIN fulfilment_nodes n ON n.id=i.node_id
      WHERE i.node_id=$1 AND i.sku_id=$2 FOR UPDATE OF i`,[line.node_id,line.sku_id])).rows[0];
    if (!stock || stock.reserved<line.quantity) throw new Error('Held quantity validation failed');
    line.fulfilment_enabled = stock.fulfilment_enabled;
  }
  return lines;
}

export async function applyResult(pool, claim, outcome, retryMs) {
  return transaction(pool, async client => {
    // Shared lock order: checkout key -> order -> reservation -> canonical inventory.
    // Claiming work locks ONLY the order and commits before entering this transaction.
    await client.query("SELECT 1 FROM idempotency_records WHERE operation='checkout' AND key=$1 FOR UPDATE",[claim.idempotency_key]);
    const order = (await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE',[claim.id])).rows[0];
    const valid = (await client.query('SELECT $1::timestamptz>clock_timestamp() AS valid',[order.lease_until])).rows[0].valid;
    if (order.claim_token!==claim.claim_token || order.state!==claim.state || !valid) return false;
    let state=order.state, result, lines;
    let reason=outcome.reason || outcome.status;
    if (order.state==='PAYMENT_PENDING' || order.state==='PAYMENT_UNKNOWN') {
      if (outcome.status==='APPROVED') state='PAID';
      else if (outcome.status==='DECLINED') { state='PAYMENT_DECLINED'; result=failure(state,'Payment was declined.'); }
      else if (outcome.status==='NO_CHARGE') { state='PAYMENT_FAILED'; result=failure(state,'Provider definitively did not charge.'); }
      else state='PAYMENT_UNKNOWN';
    } else if (order.state==='PAID') {
      lines=await lockedLines(client,order);
      if (lines.some(line=>!line.fulfilment_enabled)) {
        // A closed fulfilment node is the defined permanent failure in Phase 2.
        // Database errors or validation anomalies throw and remain recoverable PAID work.
        state='REFUND_PENDING'; reason='fulfilment node disabled';
        await client.query('UPDATE orders SET refund_id=COALESCE(refund_id,$2) WHERE id=$1',[order.id,randomUUID()]);
      } else {
        for (const line of lines) {
          await client.query('INSERT INTO shipment_lines VALUES ($1,$2,$3,$4)',[order.id,line.node_id,line.sku_id,line.quantity]);
          await client.query('UPDATE inventory SET reserved=reserved-$3,sold=sold+$3 WHERE node_id=$1 AND sku_id=$2',[line.node_id,line.sku_id,line.quantity]);
        }
        await client.query("UPDATE reservations SET state='CONSUMED' WHERE id=$1",[order.reservation_id]);
        state='CONFIRMED';
        result={status:201,body:{orderId:order.id,shipments:lines.map(l=>({nodeId:l.node_id,skuId:l.sku_id,quantity:l.quantity}))}};
      }
    } else if (order.state==='REFUND_PENDING' && outcome.status==='REFUNDED') {
      state='REFUNDED'; result=failure(state,'Fulfilment failed; the charge was refunded.');
    }
    if (['PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED'].includes(state)) {
      lines=await lockedLines(client,order);
      for (const line of lines) await client.query('UPDATE inventory SET reserved=reserved-$3,available=available+$3 WHERE node_id=$1 AND sku_id=$2',[line.node_id,line.sku_id,line.quantity]);
      await client.query("UPDATE reservations SET state='RELEASED' WHERE id=$1",[order.reservation_id]);
      result.body.orderId=order.id;
    }
    if (result) await client.query("UPDATE idempotency_records SET status=$2,body=$3 WHERE operation='checkout' AND key=$1",[order.idempotency_key,result.status,result.body]);
    await client.query(`UPDATE orders SET state=$2,last_reason=$3,claim_token=NULL,lease_until=NULL,
      due_at=clock_timestamp()+$4*interval '1 millisecond' WHERE id=$1`,[order.id,state,reason,state!==order.state?0:retryMs]);
    await client.query('INSERT INTO order_events(order_id,replica,from_state,to_state,reason,claim_token) VALUES ($1,$2,$3,$4,$5,$6)',[order.id,claim.claimed_by,order.state,state,reason,claim.claim_token]);
    console.log(JSON.stringify({orderId:order.id,replica:claim.claimed_by,from:order.state,to:state,reason}));
    return true;
  });
}
