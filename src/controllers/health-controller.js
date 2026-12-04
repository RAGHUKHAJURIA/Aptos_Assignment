import { jsonView } from '../views/json-view.js';
export function describeReplica(_req,res) {
  res.json({
    service:'Aptos Inventory API',
    replica:process.env.REPLICA_NAME || process.env.REPLICA_ID || 'local',
    routes:{readiness:'GET /ready',inventory:'GET /inventory',reserve:'POST /reservations',checkout:'POST /checkout'}
  });
}
export function createHealthController(pool) {
  return async function getReadiness(req,res) {
    try {
      const migrated=await pool.query("SELECT 1 FROM schema_migrations WHERE name='003_distances.sql'");
      if(!migrated.rowCount) throw new Error('Migrations are incomplete');
      const provider=await fetch((process.env.PAYMENT_URL || 'http://127.0.0.1:4000')+'/ready',
        {signal:AbortSignal.timeout(1000)});
      if(!provider.ok || !(await provider.json()).ready) throw new Error('Payment provider is unavailable');
      jsonView.readiness(res,true);
    }
    catch { jsonView.readiness(res,false); }
  };
}
