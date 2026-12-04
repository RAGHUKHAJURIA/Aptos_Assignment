import { randomUUID } from 'node:crypto';
import { transaction } from '../config/database.js';
import { planHold } from '../services/cart-service.js';
import { HttpError } from '../errors/http-error.js';
class StalePlan extends Error {}
const shortage = { status: 409, body: { error: { code: 'OUT_OF_STOCK', message: 'The entire cart cannot be held.' } } };
export async function reserve(pool, cart) {
  const skuIds = cart.lines.map(l => l.skuId);
  for (let attempt = 0; attempt < 5; attempt++) {
    // Allocation search is outside the stock transaction. Only its result is validated under locks.
    const rows = (await pool.query(
      'SELECT * FROM inventory WHERE sku_id = ANY($1::text[]) ORDER BY node_id, sku_id', [skuIds])).rows;
    const plan = planHold(cart.lines, rows);
    try {
      return await transaction(pool, async client => {
        // A concurrent insert waits on the unique key. Rollback lets the waiter claim it.
        const claim = await client.query(
          "INSERT INTO idempotency_records(operation,key,fingerprint) VALUES ('reservations',$1,$2) ON CONFLICT DO NOTHING RETURNING key",
          [cart.key, cart.fingerprint]);
        if (!claim.rowCount) {
          const prior = (await client.query(
            "SELECT fingerprint,status,body FROM idempotency_records WHERE operation='reservations' AND key=$1", [cart.key])).rows[0];
          if (prior.fingerprint !== cart.fingerprint)
            throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', 'This key was used with a different cart.');
          if (!prior.status) throw new Error('Committed idempotency record has no outcome');
          return { status: prior.status, body: prior.body };
        }
        let result;
        if (!plan) {
          // A negative snapshot is insufficient. Lock all candidates for these SKUs and
          // verify a shortage. If capacity appeared, roll back and plan outside locks.
          const locked = (await client.query(
            'SELECT * FROM inventory WHERE sku_id = ANY($1::text[]) ORDER BY node_id, sku_id FOR UPDATE', [skuIds])).rows;
          const enough = cart.lines.every(line => locked.filter(r => r.sku_id === line.skuId)
            .reduce((n,r) => n + r.available - r.safety_stock, 0) >= line.quantity);
          if (enough) throw new StalePlan();
          result = shortage;
        } else {
          // Lock only planned stock, always ascending (node_id, sku_id).
          for (const line of plan) {
            const row = (await client.query(
              'SELECT available,safety_stock FROM inventory WHERE node_id=$1 AND sku_id=$2 FOR UPDATE',
              [line.nodeId, line.skuId])).rows[0];
            if (!row || row.available - row.safety_stock < line.quantity) throw new StalePlan();
          }
          const id = randomUUID();
          const reservation = (await client.query(
            "INSERT INTO reservations(id,idempotency_key,state) VALUES ($1,$2,'HELD') RETURNING expires_at",
            [id, cart.key])).rows[0];
          for (const line of plan) {
            await client.query(
              'UPDATE inventory SET available=available-$3, reserved=reserved+$3 WHERE node_id=$1 AND sku_id=$2',
              [line.nodeId, line.skuId, line.quantity]);
            await client.query('INSERT INTO reservation_lines VALUES ($1,$2,$3,$4)',
              [id, line.nodeId, line.skuId, line.quantity]);
          }
          result = { status: 201, body: { reservationId: id, expiresAt: reservation.expires_at.toISOString(), lines: plan } };
        }
        await client.query(
          "UPDATE idempotency_records SET status=$2,body=$3 WHERE operation='reservations' AND key=$1",
          [cart.key, result.status, result.body]);
        return result;
      });
    } catch (error) {
      if (!(error instanceof StalePlan) && !['40001','40P01'].includes(error.code)) throw error;
    }
  }
  throw new HttpError(503, 'RESERVATION_BUSY', 'Stock changed repeatedly; retry with the same key.');
}
