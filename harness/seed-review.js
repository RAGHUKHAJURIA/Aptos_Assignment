import {createPool,transaction} from '../src/config/database.js';
import {requireTestDatabase} from './fixtures.js';

const pool=createPool();
try {
  await requireTestDatabase(pool);
  await transaction(pool,async client=>{
    for(const [id,distance] of [['REVIEW-W1',10],['REVIEW-S7',5],['REVIEW-W2',40],['REVIEW-LAST-NODE',1],['REVIEW-COMP-NODE',2]]) {
      await client.query('INSERT INTO fulfilment_nodes(id) VALUES ($1) ON CONFLICT(id) DO UPDATE SET fulfilment_enabled=true',[id]);
      await client.query(`INSERT INTO node_distances(destination_id,node_id,distance_km) VALUES ('DEFAULT',$1,$2)
        ON CONFLICT(destination_id,node_id) DO UPDATE SET distance_km=EXCLUDED.distance_km`,[id,distance]);
    }
    for(const sku of ['REVIEW-A','REVIEW-B','REVIEW-C','REVIEW-LAST','REVIEW-COMP'])
      await client.query('INSERT INTO skus(id) VALUES ($1) ON CONFLICT DO NOTHING',[sku]);
    const rows=[['REVIEW-W1','REVIEW-A',5],['REVIEW-W1','REVIEW-B',5],['REVIEW-S7','REVIEW-C',5],
      ['REVIEW-W2','REVIEW-A',5],['REVIEW-W2','REVIEW-B',5],['REVIEW-W2','REVIEW-C',5],['REVIEW-LAST-NODE','REVIEW-LAST',1],['REVIEW-COMP-NODE','REVIEW-COMP',2]];
    for(const [node,sku,stock] of rows)
      await client.query(`INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock) VALUES ($1,$2,$3,$3,0)
        ON CONFLICT(node_id,sku_id) DO NOTHING`,[node,sku,stock]);
  });
  console.log('Isolated review fixture added; stock counters were preserved.');
} finally {await pool.end();}
