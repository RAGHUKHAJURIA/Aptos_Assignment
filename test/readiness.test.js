import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealthController } from '../src/controllers/health-controller.js';

async function readiness({migration=true,provider=true,databaseError=false}={}) {
  const original=globalThis.fetch;
  globalThis.fetch=async()=>({ok:provider,json:async()=>({ready:provider})});
  const pool={query:async()=>{
    if(databaseError) throw new Error('Database unavailable');
    return {rowCount:Number(migration)};
  }};
  const res={status(code){this.code=code;return this;},json(body){this.body=body;return this;}};
  try {await createHealthController(pool)({},res);return {code:res.code,body:res.body};}
  finally {globalThis.fetch=original;}
}

test('readiness requires completed migrations and the provider',async()=>{
  assert.deepEqual(await readiness(),{code:200,body:{ready:true}});
  for(const failure of [{migration:false},{provider:false},{databaseError:true}])
    assert.deepEqual(await readiness(failure),{code:503,body:{ready:false}});
});
