import { createPool } from './config/database.js';
import { createApp } from './app.js';
import { startExpiryWorker } from './workers/expiry-worker.js';
import { startCheckoutWorker } from './workers/checkout-worker.js';
import { randomUUID } from 'node:crypto';
const pool = createPool();
const replica=process.env.REPLICA_ID ||= randomUUID();
const afterProvider=process.env.CHECKOUT_TEST_HOOKS==='1' ? await (await import('../harness/worker-gate.js')).createGate(pool) : undefined;
pool.on('error', error => console.error('Idle database connection failed', { code: error.code, message: error.message }));
const server = createApp(pool).listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('API listening', server.address().port));
server.requestTimeout = 30000;
server.headersTimeout = 10000;
const stopWorker = startExpiryWorker(pool);
const stopCheckout = startCheckoutWorker(pool,{replica,url:process.env.PAYMENT_URL || 'http://127.0.0.1:4000',afterProvider});
let stopping;
function shutdown() {
  if (stopping) return stopping;
  stopping = (async () => {
    const drained = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await Promise.all([drained, stopWorker(), stopCheckout()]);
    await pool.end();
  })().catch(error => { console.error('Shutdown failed', error); process.exitCode = 1; });
  return stopping;
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
