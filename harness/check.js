import { createPool } from '../src/config/database.js';
import { checkInvariants } from './invariants.js';
const pool = createPool();
try {
  const failures = await checkInvariants(pool);
  if (failures.length) { console.error(JSON.stringify(failures,null,2)); process.exitCode = 1; }
  else console.log('All Phase 1 to 3 invariants hold.');
} catch (error) { console.error('Invariant check failed:', error.message); process.exitCode = 1; }
finally { await pool.end(); }
