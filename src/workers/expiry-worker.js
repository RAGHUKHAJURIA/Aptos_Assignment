import { transaction } from '../config/database.js';
export async function releaseOneExpired(pool) {
  return transaction(pool, async client => {
    // Reservation first, then stock; checkout must use the same order.
    const hold = (await client.query(
      "SELECT id FROM reservations WHERE state='HELD' AND expires_at <= clock_timestamp() ORDER BY expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];
    if (!hold) return false;
    const lines = (await client.query(
      'SELECT * FROM reservation_lines WHERE reservation_id=$1 ORDER BY node_id,sku_id', [hold.id])).rows;
    for (const line of lines) {
      await client.query('SELECT 1 FROM inventory WHERE node_id=$1 AND sku_id=$2 FOR UPDATE', [line.node_id, line.sku_id]);
    }
    for (const line of lines) {
      await client.query('UPDATE inventory SET reserved=reserved-$3,available=available+$3 WHERE node_id=$1 AND sku_id=$2',
        [line.node_id, line.sku_id, line.quantity]);
    }
    await client.query("UPDATE reservations SET state='EXPIRED' WHERE id=$1", [hold.id]);
    return true;
  });
}
export function startExpiryWorker(pool, { intervalMs = 1000, batchSize = 50, logger = console } = {}) {
  let stopped = false, timer, active = Promise.resolve();
  async function sweep() {
    try {
      // One transaction per reservation prevents accumulated, conflicting stock lock orders.
      for (let i = 0; i < batchSize && !stopped; i++) if (!await releaseOneExpired(pool)) break;
    } catch (error) { logger.error('Expiry sweep failed', { code: error.code, message: error.message }); }
    finally { if (!stopped) timer = setTimeout(schedule, intervalMs); }
  }
  function schedule() { active = sweep(); }
  schedule();
  return async function stop() { stopped = true; clearTimeout(timer); await active; };
}
