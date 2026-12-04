import pg from 'pg';
export function createPool(connectionString = process.env.DATABASE_URL) {
  return new pg.Pool({
    connectionString,
    max: 20, connectionTimeoutMillis: 5000,
    statement_timeout: 15000, idle_in_transaction_session_timeout: 20000
  });
}
export async function transaction(pool, work) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}
