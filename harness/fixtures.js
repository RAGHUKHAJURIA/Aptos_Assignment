import { randomUUID } from 'node:crypto';
import { transaction } from '../src/config/database.js';
export async function requireTestDatabase(pool) {
  if (process.env.PHASE1_TEST !== '1') throw new Error('Set PHASE1_TEST=1 only for an isolated test database.');
  const { rows } = await pool.query('SELECT current_database() AS name');
  if (!/^aptos_phase1_test(?:_[a-z0-9]+)?$/.test(rows[0].name))
    throw new Error('Refusing fixture mutations outside aptos_phase1_test[_suffix].');
}
// Every invocation owns new rows; no TRUNCATE, global reset, or reviewer data deletion.
export async function fixture(pool, rows) {
  await requireTestDatabase(pool);
  const prefix = 't' + randomUUID().replaceAll('-', '').slice(0,16);
  const node = id => prefix + '-' + id;
  const sku = id => prefix + '-' + id;
  await transaction(pool, async client => {
    for (const r of rows) {
      await client.query('INSERT INTO fulfilment_nodes(id) VALUES ($1) ON CONFLICT DO NOTHING', [node(r.node)]);
      await client.query(`INSERT INTO node_distances(destination_id,node_id,distance_km) VALUES ('DEFAULT',$1,$2)
        ON CONFLICT (destination_id,node_id) DO NOTHING`,
        [node(r.node),r.distanceKm ?? 100]);
      await client.query('INSERT INTO skus VALUES ($1) ON CONFLICT DO NOTHING', [sku(r.sku)]);
      await client.query('INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock) VALUES ($1,$2,$3,$3,$4)',
        [node(r.node), sku(r.sku), r.stock, r.safety ?? 0]);
    }
  });
  return { prefix, node, sku, key: label => prefix + '-' + label };
}
export async function inventorySnapshot(pool, f) {
  return (await pool.query('SELECT * FROM inventory WHERE node_id LIKE $1 ORDER BY node_id,sku_id', [f.prefix + '%'])).rows;
}
export async function poll(check, { timeoutMs = 12000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('Polling deadline exceeded');
}
