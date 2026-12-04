import { createPool, transaction } from '../src/config/database.js';
const pool = createPool();
try {
  await transaction(pool, async client => {
    for (const [node,distance] of [['NODE-A',10],['NODE-B',40]]) {
      await client.query('INSERT INTO fulfilment_nodes(id) VALUES ($1) ON CONFLICT DO NOTHING',[node]);
      await client.query(`INSERT INTO node_distances(destination_id,node_id,distance_km) VALUES ('DEFAULT',$1,$2)
        ON CONFLICT (destination_id,node_id) DO NOTHING`,[node,distance]);
    }
    for (const sku of ['SKU-A','SKU-B']) await client.query('INSERT INTO skus VALUES ($1) ON CONFLICT DO NOTHING',[sku]);
    for (const [node,sku,stock,safety] of [
      ['NODE-A','SKU-A',3,2],['NODE-B','SKU-A',10,1],
      ['NODE-A','SKU-B',4,0],['NODE-B','SKU-B',6,1]
    ]) await client.query('INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock) VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING',[node,sku,stock,safety]);
  });
  console.log('Demo fixture exists; existing stock and holds were preserved.');
} finally { await pool.end(); }
