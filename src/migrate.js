import { readdir, readFile } from 'node:fs/promises';
import { createPool, transaction } from './config/database.js';
const pool = createPool();
try {
  await transaction(pool, async client => {
    // Also protects against two accidentally launched migration services.
    await client.query('SELECT pg_advisory_xact_lock(710001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    for (const name of (await readdir(new URL('../migrations/', import.meta.url))).filter(n => n.endsWith('.sql')).sort()) {
      if ((await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name])).rowCount) continue;
      await client.query(await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8'));
      await client.query('INSERT INTO schema_migrations VALUES ($1)', [name]);
      console.log('Applied', name);
    }
  });
} finally { await pool.end(); }
