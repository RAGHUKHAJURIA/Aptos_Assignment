import { HttpError } from '../errors/http-error.js';

const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const integer=(value,fallback,min,max,name)=>{
  if(value===undefined) return fallback;
  if(!/^\d+$/.test(value)) throw new HttpError(400,'INVALID_QUERY',`${name} must be an integer.`);
  const parsed=Number(value);
  if(!Number.isSafeInteger(parsed)||parsed<min||parsed>max) throw new HttpError(400,'INVALID_QUERY',`${name} must be from ${min} to ${max}.`);
  return parsed;
};
function filterText(value,name) {
  if(value===undefined) return undefined;
  if(typeof value!=='string'||!value.trim()||value.length>100) throw new HttpError(400,'INVALID_QUERY',`${name} must contain 1 to 100 characters.`);
  return value.trim();
}
export async function listInventory(pool,query) {
  const search=filterText(query.q,'q');
  const nodeId=filterText(query.nodeId,'nodeId');
  const skuId=filterText(query.skuId,'skuId');
  const limit=integer(query.limit,100,1,200,'limit');
  const offset=integer(query.offset,0,0,100000,'offset');
  const values=[search??null,nodeId??null,skuId??null];
  const where=`($1::text IS NULL OR strpos(lower(i.sku_id),lower($1))>0 OR strpos(lower(i.node_id),lower($1))>0)
    AND ($2::text IS NULL OR i.node_id=$2) AND ($3::text IS NULL OR i.sku_id=$3)`;
  const total=Number((await pool.query(`SELECT count(*)::int AS total FROM inventory i WHERE ${where}`,values)).rows[0].total);
  const rows=(await pool.query(`SELECT i.node_id AS "nodeId",i.sku_id AS "skuId",i.initial,i.available,
      i.safety_stock AS "safetyStock",i.available-i.safety_stock AS sellable,i.reserved,i.sold
    FROM inventory i WHERE ${where} ORDER BY i.sku_id,i.node_id LIMIT $4 OFFSET $5`,[...values,limit,offset])).rows;
  const summary=(await pool.query(`SELECT count(*)::int AS "inventoryRows",count(DISTINCT sku_id)::int AS skus,
      count(DISTINCT node_id)::int AS nodes,COALESCE(sum(available),0)::bigint AS available,
      COALESCE(sum(safety_stock),0)::bigint AS "safetyStock",COALESCE(sum(available-safety_stock),0)::bigint AS sellable,
      COALESCE(sum(reserved),0)::bigint AS reserved,COALESCE(sum(sold),0)::bigint AS sold
    FROM inventory i WHERE ${where}`,values)).rows[0];
  return {rows,total,limit,offset,summary,refreshedAt:(await pool.query('SELECT clock_timestamp() AS time')).rows[0].time.toISOString()};
}

export async function listRecentActivity(pool,query) {
  const limit=integer(query.limit,8,1,25,'limit');
  const rows=(await pool.query(`SELECT r.id AS "reservationId",r.state AS "reservationState",
      r.created_at AS "createdAt",r.expires_at AS "expiresAt",
      o.id AS "orderId",o.state AS "orderState"
    FROM reservations r LEFT JOIN orders o ON o.reservation_id=r.id
    ORDER BY r.created_at DESC,r.id DESC LIMIT $1`,[limit])).rows;
  return {rows,refreshedAt:(await pool.query('SELECT clock_timestamp() AS time')).rows[0].time.toISOString()};
}

export async function getReservation(pool,id) {
  if(!uuidPattern.test(id)) throw new HttpError(400,'INVALID_ID','Reservation ID must be a UUID.');
  const row=(await pool.query(`SELECT id,state,created_at AS "createdAt",expires_at AS "expiresAt"
    FROM reservations WHERE id=$1`,[id])).rows[0];
  if(!row) throw new HttpError(404,'RESERVATION_NOT_FOUND','Reservation does not exist.');
  row.lines=(await pool.query(`SELECT node_id AS "nodeId",sku_id AS "skuId",quantity FROM reservation_lines
    WHERE reservation_id=$1 ORDER BY node_id,sku_id`,[id])).rows;
  row.order=(await pool.query('SELECT id,state FROM orders WHERE reservation_id=$1',[id])).rows[0]??null;
  row.refreshedAt=(await pool.query('SELECT clock_timestamp() AS time')).rows[0].time.toISOString();
  return row;
}

export async function getOrder(pool,id) {
  if(!uuidPattern.test(id)) throw new HttpError(400,'INVALID_ID','Order ID must be a UUID.');
  const row=(await pool.query(`SELECT id,reservation_id AS "reservationId",state,charge_id AS "chargeId",
      refund_id AS "refundId",due_at AS "dueAt",last_reason AS "lastReason",created_at AS "createdAt"
    FROM orders WHERE id=$1`,[id])).rows[0];
  if(!row) throw new HttpError(404,'ORDER_NOT_FOUND','Order does not exist.');
  row.shipments=(await pool.query(`SELECT node_id AS "nodeId",sku_id AS "skuId",quantity FROM shipment_lines
    WHERE order_id=$1 ORDER BY node_id,sku_id`,[id])).rows;
  row.timeline=(await pool.query(`SELECT from_state AS "from",to_state AS "to",reason,replica,occurred_at AS "at"
    FROM order_events WHERE order_id=$1 ORDER BY id`,[id])).rows;
  row.refreshedAt=(await pool.query('SELECT clock_timestamp() AS time')).rows[0].time.toISOString();
  return row;
}
