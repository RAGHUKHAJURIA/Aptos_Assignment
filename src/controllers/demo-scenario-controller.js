import { HttpError } from '../errors/http-error.js';
import { transaction } from '../config/database.js';

const modes=new Set(['approve','decline','timeout_charge','timeout_no_charge']);
export function createDemoScenarioController(pool) {
  return async function configureScenario(req,res) {
    if(process.env.SCENARIO_FIXTURES!=='1') throw new HttpError(404,'NOT_FOUND','Route not found.');
    const db=(await pool.query('SELECT current_database() AS name')).rows[0].name;
    if(!/^aptos_phase1_test(?:_[a-z0-9]+)?$/.test(db)) throw new HttpError(404,'NOT_FOUND','Route not found.');
    const {reservationId,mode,pending=false,disableHeldNodes=false}=req.body??{};
    if(typeof reservationId!=='string'||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(reservationId)||
      !modes.has(mode)||typeof pending!=='boolean'||typeof disableHeldNodes!=='boolean')
      throw new HttpError(400,'INVALID_SCENARIO','Provide a reservation UUID, supported payment mode, and boolean fixture options.');
    const configured=await transaction(pool,async client=>{
      const hold=(await client.query('SELECT state FROM reservations WHERE id=$1 FOR UPDATE',[reservationId])).rows[0];
      if(!hold||!['HELD','CHECKOUT_PENDING'].includes(hold.state)) return false;
      // Restore only this cart's fixture nodes so a compensation walkthrough cannot affect other carts.
      await client.query(`UPDATE fulfilment_nodes SET fulfilment_enabled=true WHERE id IN
        (SELECT node_id FROM reservation_lines WHERE reservation_id=$1)`,[reservationId]);
      if(disableHeldNodes) await client.query(`UPDATE fulfilment_nodes SET fulfilment_enabled=false WHERE id IN
        (SELECT node_id FROM reservation_lines WHERE reservation_id=$1)`,[reservationId]);
      await client.query(`INSERT INTO mock_provider.test_controls(reservation_id,mode,pending)
        VALUES ($1,$2,$3) ON CONFLICT(reservation_id) DO UPDATE SET mode=EXCLUDED.mode,pending=EXCLUDED.pending,
        missing=false,lookup_errors=0`,[reservationId,mode,pending]);
      return true;
    });
    if(!configured) throw new HttpError(409,'SCENARIO_RESERVATION_NOT_ACTIVE','Fixture settings require an active hold.');
    res.status(200).json({configured:true,reservationId,mode,pending,disableHeldNodes});
  };
}
export async function getDemoScenarioStatus(pool) {
  if(process.env.SCENARIO_FIXTURES!=='1') throw new HttpError(404,'NOT_FOUND','Route not found.');
  const db=(await pool.query('SELECT current_database() AS name')).rows[0].name;
  if(!/^aptos_phase1_test(?:_[a-z0-9]+)?$/.test(db)) throw new HttpError(404,'NOT_FOUND','Route not found.');
  return {enabled:true,modes:[...modes]};
}
