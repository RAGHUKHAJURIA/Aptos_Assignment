import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from '../errors/http-error.js';
import { claimCheckout as claimCheckoutModel } from '../models/checkout-model.js';
import { checkoutFailure } from '../errors/checkout-errors.js';

export function normalizeCheckout(body, key) {
  if (typeof key !== 'string' || !key.trim() || key.length > 200 ||
      !body || Object.keys(body).length !== 1 || typeof body.reservationId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.reservationId))
    throw new HttpError(400,'INVALID_REQUEST','Provide an Idempotency-Key and a UUID reservationId.');
  const reservationId = body.reservationId.toLowerCase();
  return { key, reservationId, fingerprint:createHash('sha256').update(reservationId).digest('hex') };
}
export const failure = checkoutFailure;
export async function checkout(pool, request, signal) {
  const immediate = await claimCheckoutModel(pool,request);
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
