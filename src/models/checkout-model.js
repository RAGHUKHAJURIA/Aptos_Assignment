import { randomUUID } from 'node:crypto';
import { transaction } from '../config/database.js';
import { checkoutFailure as failure } from '../errors/checkout-errors.js';
import { HttpError } from '../errors/http-error.js';
import { validatePlan } from '../services/allocation-service.js';

export async function claimCheckout(pool,request) {
  return transaction(pool,async client=>{
    // New checkout takes the idempotency key before the reservation lock.
    const claim=await client.query("INSERT INTO idempotency_records(operation,key,fingerprint) VALUES ('checkout',$1,$2) ON CONFLICT DO NOTHING RETURNING key",[request.key,request.fingerprint]);
    if (!claim.rowCount) {
      const prior=(await client.query("SELECT * FROM idempotency_records WHERE operation='checkout' AND key=$1",[request.key])).rows[0];
      if(prior.fingerprint!==request.fingerprint) throw new HttpError(409,'IDEMPOTENCY_CONFLICT','This key was used with a different reservation.');
      return prior.status?{status:prior.status,body:prior.body}:null;
    }
    const hold=(await client.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE',[request.reservationId])).rows[0];
    let result;
    if(!hold) result=failure('RESERVATION_NOT_FOUND','Reservation does not exist.');
    else if(hold.state==='EXPIRED') result=failure('RESERVATION_EXPIRED','Reservation has expired.');
    else if(hold.state!=='HELD') result=failure('RESERVATION_CLAIMED','Reservation is already claimed or finalized.');
    else if((await client.query('SELECT $1::timestamptz<=clock_timestamp() AS expired',[hold.expires_at])).rows[0].expired)
      result=failure('RESERVATION_EXPIRED','Reservation has expired.');
    if(result) {
      await client.query("UPDATE idempotency_records SET status=$2,body=$3 WHERE operation='checkout' AND key=$1",[request.key,result.status,result.body]);
      return result;
    }
    const id=randomUUID();
    await client.query(`INSERT INTO orders(id,reservation_id,idempotency_key,state,charge_id,amount)
      SELECT $1,$2,$3,'PAYMENT_PENDING',$4,sum(quantity::bigint)*100 FROM reservation_lines WHERE reservation_id=$2`,
      [id,hold.id,request.key,randomUUID()]);
    await client.query("UPDATE reservations SET state='CHECKOUT_PENDING' WHERE id=$1",[hold.id]);
    await client.query("INSERT INTO order_events(order_id,replica,to_state,reason) VALUES ($1,$2,'PAYMENT_PENDING','checkout claimed')",[id,process.env.REPLICA_ID||'api']);
    return null;
  });
}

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

const stockKey = (nodeId, skuId) => JSON.stringify([nodeId, skuId]);
const compareId = (a,b) => Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8'));
async function lockedLines(client, order, proposed = []) {
  const hold = (await client.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE',[order.reservation_id])).rows[0];
  if (hold.state !== 'CHECKOUT_PENDING') throw new Error('Checkout lost reservation ownership');
  const lines = (await client.query('SELECT * FROM reservation_lines WHERE reservation_id=$1 ORDER BY node_id,sku_id',[hold.id])).rows;
  if (!lines.length) throw new Error('Reservation has no lines');
  const keys = new Map([...lines.map(line=>[stockKey(line.node_id,line.sku_id),{nodeId:line.node_id,skuId:line.sku_id}]),
    ...proposed.map(line=>[stockKey(line.nodeId,line.skuId),{nodeId:line.nodeId,skuId:line.skuId}])]);
  const ordered=[...keys.values()].sort((a,b)=>compareId(a.nodeId,b.nodeId)||compareId(a.skuId,b.skuId));
  const stocks=new Map();
  // Reservation is already locked. Lock the union in canonical C/UTF-8 order.
  for(const key of ordered) {
    const stock=(await client.query(`SELECT i.available,i.reserved,i.safety_stock,n.fulfilment_enabled
      FROM inventory i JOIN fulfilment_nodes n ON n.id=i.node_id
      WHERE i.node_id=$1 AND i.sku_id=$2 FOR UPDATE OF i`,[key.nodeId,key.skuId])).rows[0];
    if(stock) stocks.set(stockKey(key.nodeId,key.skuId),stock);
  }
  for(const line of lines) {
    const stock=stocks.get(stockKey(line.node_id,line.sku_id));
    if(!stock || stock.reserved<line.quantity) throw new Error('Held quantity validation failed');
    line.fulfilment_enabled=stock.fulfilment_enabled;
  }
  return {lines,stocks};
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
      const locked=await lockedLines(client,order,outcome.proposal?.lines);
      lines=locked.lines;
      if (lines.some(line=>!line.fulfilment_enabled)) {
        // A closed fulfilment node is the defined permanent failure in Phase 2.
        // Database errors or validation anomalies throw and remain recoverable PAID work.
        state='REFUND_PENDING'; reason='fulfilment node disabled';
        await client.query('UPDATE orders SET refund_id=COALESCE(refund_id,$2) WHERE id=$1',[order.id,randomUUID()]);
      } else {
        const held=lines.map(line=>({nodeId:line.node_id,skuId:line.sku_id,quantity:line.quantity}));
        const demand=new Map();
        for(const line of held) demand.set(line.skuId,(demand.get(line.skuId)??0)+line.quantity);
        const cart=[...demand].map(([skuId,quantity])=>({skuId,quantity}));
        const own=new Map(held.map(line=>[stockKey(line.nodeId,line.skuId),line.quantity]));
        const candidates=[...locked.stocks].filter(([,row])=>row.fulfilment_enabled).map(([key,row])=>{
          const [nodeId,skuId]=JSON.parse(key);
          return {nodeId,capacities:{[skuId]:row.available-row.safety_stock+(own.get(key)??0)}};
        });
        // Merge per-row capacities into per-node inputs for fresh validation.
        const byNode=new Map();
        for(const node of candidates) {
          if(!byNode.has(node.nodeId)) byNode.set(node.nodeId,{nodeId:node.nodeId,capacities:{}});
          Object.assign(byNode.get(node.nodeId).capacities,node.capacities);
        }
        const proposed=outcome.proposal?.lines;
        const target=proposed && validatePlan(cart,[...byNode.values()],proposed) ? proposed : held;
        if(target===held && proposed) reason='stale proposal; original hold confirmed';
        if(!validatePlan(cart,[...byNode.values()],target)) throw new Error('Original hold could not be validated');
        const sold=new Map(target.map(line=>[stockKey(line.nodeId,line.skuId),line.quantity]));
        const affected=[...new Map([...held,...target].map(line=>[stockKey(line.nodeId,line.skuId),line])).values()]
          .sort((a,b)=>compareId(a.nodeId,b.nodeId)||compareId(a.skuId,b.skuId));
        for(const {nodeId,skuId} of affected) {
          const key=stockKey(nodeId,skuId);
          const H=own.get(key)??0,T=sold.get(key)??0;
          // Fresh-row delta: release this cart's H, then sell T. Other holds stay reserved.
          await client.query(`UPDATE inventory SET available=available+$3-$4,
            reserved=reserved-$3,sold=sold+$4 WHERE node_id=$1 AND sku_id=$2`,[nodeId,skuId,H,T]);
        }
        for(const line of target) await client.query('INSERT INTO shipment_lines VALUES ($1,$2,$3,$4)',[order.id,line.nodeId,line.skuId,line.quantity]);
        await client.query("UPDATE reservations SET state='CONSUMED' WHERE id=$1",[order.reservation_id]);
        state='CONFIRMED';
        result={status:201,body:{orderId:order.id,shipments:target}};
      }
    } else if (order.state==='REFUND_PENDING' && outcome.status==='REFUNDED') {
      state='REFUNDED'; result=failure(state,'Fulfilment failed; the charge was refunded.');
    }
    if (['PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED'].includes(state)) {
      lines=(await lockedLines(client,order)).lines;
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
