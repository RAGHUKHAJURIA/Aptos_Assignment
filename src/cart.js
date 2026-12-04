import { createHash } from 'node:crypto';
export class HttpError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const MAX_QUANTITY = 2147483647;
export function normalizeCart(body, key) {
  if (typeof key !== 'string' || !key.trim() || key.length > 200)
    throw new HttpError(400, 'INVALID_REQUEST', 'Idempotency-Key must contain 1–200 characters.');
  if (!body || Object.keys(body).some(k => k !== 'lines') ||
      !Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100)
    throw new HttpError(400, 'INVALID_REQUEST', 'Provide 1–100 cart lines.');
  const totals = new Map();
  for (const line of body.lines) {
    if (!line || Object.keys(line).some(k => !['skuId', 'quantity'].includes(k)) ||
        typeof line.skuId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(line.skuId) ||
        !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY)
      throw new HttpError(400, 'INVALID_REQUEST', 'Each line requires a SKU ID and a positive 32-bit integer quantity.');
    const total = (totals.get(line.skuId) ?? 0) + line.quantity;
    if (total > MAX_QUANTITY) throw new HttpError(400, 'INVALID_REQUEST', 'Merged quantity exceeds 2147483647.');
    totals.set(line.skuId, total);
  }
  const lines = [...totals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([skuId, quantity]) => ({ skuId, quantity }));
  return { key, lines, fingerprint: createHash('sha256').update(JSON.stringify(lines)).digest('hex') };
}
// Input rows are ordered by the database's C collation.
export function planHold(lines, rows) {
  const plan = [];
  for (const { skuId, quantity } of lines) {
    let remaining = quantity;
    for (const row of rows) {
      if (row.sku_id !== skuId) continue;
      const held = Math.min(remaining, row.available - row.safety_stock);
      if (held > 0) plan.push({ nodeId: row.node_id, skuId, quantity: held });
      remaining -= held;
      if (!remaining) break;
    }
    if (remaining) return null;
  }
  // Match PostgreSQL C collation even for non-ASCII node IDs.
  const compare = (a,b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  return plan.sort((a,b) => compare(a.nodeId,b.nodeId) || compare(a.skuId,b.skuId));
}
