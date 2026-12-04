import { setTimeout as delay } from 'node:timers/promises';
import { requireTestDatabase } from './fixtures.js';
// Only loaded with CHECKOUT_TEST_HOOKS=1, and only in a guarded test database.
export async function createGate(pool) {
  await requireTestDatabase(pool);
  return async (claim,outcome,signal)=>{
    if (claim.state!=='PAYMENT_PENDING' || outcome.status!=='APPROVED') return;
    const gate=(await pool.query(`UPDATE mock_provider.worker_gates SET reached=true,replica=$2,reached_at=clock_timestamp(),claim_token=$3
      WHERE reservation_id=$1 AND blocked AND NOT reached RETURNING *`,[claim.reservation_id,claim.claimed_by,claim.claim_token])).rows[0];
    if (!gate) return;
    while (!signal.aborted && (await pool.query('SELECT blocked FROM mock_provider.worker_gates WHERE reservation_id=$1',[claim.reservation_id])).rows[0]?.blocked)
      await delay(25,undefined,{signal});
  };
}
