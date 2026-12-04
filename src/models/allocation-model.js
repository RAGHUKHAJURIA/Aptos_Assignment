import { optimizeAllocation } from '../services/allocation-service.js';

export async function readAllocationProposal(pool, order, maxStates) {
  // One statement gives the optimizer a consistent, unlocked stock snapshot.
  const rows = (await pool.query(`SELECT i.node_id,i.sku_id,i.available,i.safety_stock,
      n.fulfilment_enabled,d.distance_km,COALESCE(l.quantity,0)::int AS own_held
    FROM inventory i JOIN fulfilment_nodes n ON n.id=i.node_id
    LEFT JOIN node_distances d ON d.node_id=i.node_id AND d.destination_id='DEFAULT'
    LEFT JOIN reservation_lines l ON l.reservation_id=$1 AND l.node_id=i.node_id AND l.sku_id=i.sku_id
    WHERE i.sku_id IN (SELECT sku_id FROM reservation_lines WHERE reservation_id=$1)
    ORDER BY i.node_id,i.sku_id`,[order.reservation_id])).rows;
  const hold=rows.filter(row=>row.own_held>0).map(row=>({nodeId:row.node_id,skuId:row.sku_id,quantity:row.own_held}));
  if (!hold.length) throw new Error('Reservation has no allocation lines');
  if (hold.some(line=>!rows.find(row=>row.node_id===line.nodeId).fulfilment_enabled)) return null;
  const demand=new Map();
  for(const line of hold) demand.set(line.skuId,(demand.get(line.skuId)??0)+line.quantity);
  const nodes=new Map();
  for(const row of rows) {
    if (!row.fulfilment_enabled) continue;
    if (row.distance_km===null || !Number.isFinite(row.distance_km))
      throw new Error(`Missing distance for node ${row.node_id}`);
    if(!nodes.has(row.node_id)) nodes.set(row.node_id,{nodeId:row.node_id,distanceKm:row.distance_km,capacities:{}});
    nodes.get(row.node_id).capacities[row.sku_id]=row.available-row.safety_stock+row.own_held;
  }
  return optimizeAllocation({cart:[...demand].map(([skuId,quantity])=>({skuId,quantity})),
    nodes:[...nodes.values()],hold,maxStates});
}
