import test from 'node:test';
import assert from 'node:assert/strict';
import { startExpiryWorker } from '../src/workers/expiry-worker.js';
import { poll } from '../harness/fixtures.js';
test('worker logs a failed sweep, retries, never overlaps, and drains on stop', {timeout:5000}, async () => {
  let attempts=0, active=0, maximum=0, released=0;
  const errors=[];
  const pool={
    async connect() {
      attempts++;
      if (attempts===1) throw new Error('Injected connection failure');
      active++; maximum=Math.max(maximum,active);
      return {
        async query(sql) {
          await new Promise(resolve=>setTimeout(resolve,5));
          return {rows:[]};
        },
        release() { active--; released++; }
      };
    }
  };
  const stop=startExpiryWorker(pool,{intervalMs:1,batchSize:2,logger:{error:(...args)=>errors.push(args)}});
  try {
    await poll(()=>released>=2,{timeoutMs:2000,intervalMs:5});
  } finally { await stop(); }
  assert.equal(errors.length,1);
  assert.equal(maximum,1);
  assert.equal(active,0);
  const stoppedAt=attempts;
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(attempts,stoppedAt);
});
