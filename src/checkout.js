import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './cart.js';
import { transaction } from './db.js';

export function normalizeCheckout(body, key) {
  if (typeof key !== 'string' || !key.trim() || key.length > 200 ||
      !body || Object.keys(body).length !== 1 || typeof body.reservationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.reservationId))
    throw new HttpError(400,'INVALID_REQUEST','Provide an Idempotency-Key and a UUID reservationId.');
  const reservationId = body.reservationId.toLowerCase();
  return { key, reservationId, fingerprint:createHash('sha256').update(reservationId).digest('hex') };
}
export const failure = (code, message) => ({ status:409, body:{error:{code,message}} });
export async function claimCheckout(pool, request) {
  return transaction(pool, async client => {
    // Key first, then reservation. No existing order is locked on this path.
    const claim = await client.query("INSERT INTO idempotency_records(operation,key,fingerprint) VALUES ('checkout',$1,$2) ON CONFLICT DO NOTHING RETURNING key",[request.key,request.fingerprint]);
    if (!claim.rowCount) {
      const prior = (await client.query("SELECT * FROM idempotency_records WHERE operation='checkout' AND key=$1",[request.key])).rows[0];
      if (prior.fingerprint !== request.fingerprint) throw new HttpError(409,'IDEMPOTENCY_CONFLICT','This key was used with a different reservation.');
      return prior.status ? {status:prior.status,body:prior.body} : null;
    }
    const hold = (await client.query('SELECT * FROM reservations WHERE id=$1 FOR UPDATE',[request.reservationId])).rows[0];
    let result;
    if (!hold) result = failure('RESERVATION_NOT_FOUND','Reservation does not exist.');
    else if (hold.state === 'EXPIRED') result = failure('RESERVATION_EXPIRED','Reservation has expired.');
    else if (hold.state !== 'HELD') result = failure('RESERVATION_CLAIMED','Reservation is already claimed or finalized.');
    else {
      // Separate statement AFTER the lock: transaction start time is not a deadline check.
      const expired = (await client.query('SELECT $1::timestamptz <= clock_timestamp() AS expired',[hold.expires_at])).rows[0].expired;
      if (expired) result = failure('RESERVATION_EXPIRED','Reservation has expired.');
    }
    if (result) {
      await client.query("UPDATE idempotency_records SET status=$2,body=$3 WHERE operation='checkout' AND key=$1",[request.key,result.status,result.body]);
      return result;
    }
    const id = randomUUID();
    // Mock catalog price: 100 cents per unit. Persist once; retries never recalculate it.
    await client.query(`INSERT INTO orders(id,reservation_id,idempotency_key,state,charge_id,amount)
      SELECT $1,$2,$3,'PAYMENT_PENDING',$4,sum(quantity::bigint)*100 FROM reservation_lines WHERE reservation_id=$2`,
      [id,hold.id,request.key,randomUUID()]);
    await client.query("UPDATE reservations SET state='CHECKOUT_PENDING' WHERE id=$1",[hold.id]);
    await client.query("INSERT INTO order_events(order_id,replica,to_state,reason) VALUES ($1,$2,'PAYMENT_PENDING','checkout claimed')",[id,process.env.REPLICA_ID || 'api']);
    return null;
  });
}
export async function checkout(pool, request, signal) {
  const immediate = await claimCheckout(pool,request);
  if (immediate) return immediate;
  const deadline = Date.now()+25000;
  // A waiter never owns a transaction or a checked-out connection between polls.
  while (!signal.aborted && Date.now()<deadline) {
    const row = (await pool.query("SELECT status,body FROM idempotency_records WHERE operation='checkout' AND key=$1",[request.key])).rows[0];
    if (row.status) return {status:row.status,body:row.body};
    await delay(75,undefined,{signal});
  }
  throw new HttpError(503,'CHECKOUT_PENDING','Checkout is still processing; retry with the same key.');
}
