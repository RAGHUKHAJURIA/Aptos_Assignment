import { createPool } from '../src/config/database.js';
import { requireTestDatabase, poll } from './fixtures.js';
import { startReplica, stopReplica, runNode } from './processes.js';
const replicas = [];
let provider;
const pool = createPool();
try {
  await requireTestDatabase(pool);
  await runNode(['src/migrate.js']);
  if (!process.env.PAYMENT_URL) {
    provider=await startReplica({script:'harness/payment-provider.js',env:{MOCK_TEST_CONTROLS:'1'}});
    process.env.PAYMENT_URL=provider.url;
  }
  process.env.CHECKOUT_TEST_HOOKS='1';
  let urls = process.env.API_URLS;
  if (!urls) {
    replicas.push(await startReplica());
    replicas.push(await startReplica());
    urls = replicas.map(r => r.url).join(',');
  }
  if (urls.split(',').length !== 2) throw new Error('API_URLS must contain exactly two replica URLs.');
  for (const url of urls.split(',')) await poll(async () => {
    try { return (await fetch(url + '/ready', { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
  });
  const phase1=['test/unit.test.js','test/worker.test.js','test/integration.test.js','test/readiness.test.js','test/review.test.js'];
  const phase2=['test/checkout.test.js','test/recovery.test.js'];
  const phase3=['test/allocation.unit.test.js','test/allocation.integration.test.js','test/comparison.test.js'];
  const files=process.argv.includes('--crash')?['test/recovery.test.js']:
    process.argv.includes('--phase1')?phase1:process.argv.includes('--phase2')?phase2:
    process.argv.includes('--phase3')?phase3:[...phase1,...phase2,...phase3];
  await runNode(['--test','--test-concurrency=1','--test-timeout=120000',...files],
    { ...process.env, API_URLS: urls });
  await runNode(['harness/check.js']);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await Promise.all(replicas.map(r => stopReplica(r))); if(provider) await stopReplica(provider); await pool.end(); }
