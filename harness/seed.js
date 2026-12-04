import { createPool, transaction } from '../src/db.js';
const pool = createPool();
try {
  await transaction(pool, async client => {
    for (const node of ['NODE-A','NODE-B']) await client.query('INSERT INTO fulfilment_nodes VALUES ($1) ON CONFLICT DO NOTHING',[node]);
    for (const sku of ['SKU-A','SKU-B']) await client.query('INSERT INTO skus VALUES ($1) ON CONFLICT DO NOTHING',[sku]);
    for (const [node,sku,stock,safety] of [
      ['NODE-A','SKU-A',3,2],['NODE-B','SKU-A',10,1],
      ['NODE-A','SKU-B',4,0],['NODE-B','SKU-B',6,1]
    ]) await client.query('INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock) VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING',[node,sku,stock,safety]);
  });
  console.log('Demo fixture exists; existing stock and holds were preserved.');
} finally { await pool.end(); }
