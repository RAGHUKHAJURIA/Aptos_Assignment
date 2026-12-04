import { transaction } from '../src/config/database.js';
export async function checkInvariants(pool) {
  return transaction(pool, async client => {
    // All checks see one snapshot, including when the expiry workers are active.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const failures = (await client.query(`
      SELECT i.node_id, i.sku_id, i.initial, i.sold, i.reserved, i.available,
             i.safety_stock, COALESCE(h.quantity,0)::text AS held_quantity
      FROM inventory i
      LEFT JOIN (
        SELECT l.node_id,l.sku_id,sum(l.quantity) AS quantity
        FROM reservation_lines l JOIN reservations r ON r.id=l.reservation_id
        WHERE r.state IN ('HELD','CHECKOUT_PENDING')
        GROUP BY l.node_id,l.sku_id
      ) h USING(node_id,sku_id)
      WHERE i.sold::bigint+i.reserved+i.available <> i.initial
         OR i.available < i.safety_stock OR i.safety_stock < 0
         OR i.sold < 0 OR i.reserved < 0 OR i.available < 0
         OR i.reserved <> COALESCE(h.quantity,0)
      ORDER BY i.node_id,i.sku_id`)).rows.map(row => ({ violation: 'STOCK_OR_HELD_LINES', ...row }));
    const duplicates = (await client.query(`
      SELECT r.operation,r.idempotency_key,l.node_id,l.sku_id
      FROM reservations r JOIN reservation_lines l ON l.reservation_id=r.id
      WHERE (r.operation,r.idempotency_key) IN (
        SELECT operation,idempotency_key FROM reservations GROUP BY operation,idempotency_key HAVING count(*) > 1
      )`)).rows;
    failures.push(...duplicates.map(row => ({ violation: 'DUPLICATE_COMMITTED_HOLD', ...row })));
    const outcomes = (await client.query(`
      SELECT i.operation,i.key, r.id, l.node_id,l.sku_id
      FROM idempotency_records i
      LEFT JOIN reservations r ON r.operation=i.operation AND r.idempotency_key=i.key
      LEFT JOIN reservation_lines l ON l.reservation_id=r.id
      WHERE i.operation='reservations' AND (
        i.status IS NULL OR
        (i.status=201 AND (r.id IS NULL OR l.reservation_id IS NULL OR
          i.body->>'reservationId' IS DISTINCT FROM r.id::text)) OR
        (i.status=409 AND r.id IS NOT NULL)
      )`)).rows;
    failures.push(...outcomes.map(row => ({ violation: 'IDEMPOTENCY_OUTCOME', ...row })));
    const sold = (await client.query(`
      SELECT i.node_id,i.sku_id,i.sold,COALESCE(a.quantity,0)::text AS allocated
      FROM inventory i LEFT JOIN (
        SELECT s.node_id,s.sku_id,sum(s.quantity) AS quantity FROM shipment_lines s
        JOIN orders o ON o.id=s.order_id WHERE o.state='CONFIRMED' GROUP BY s.node_id,s.sku_id
      ) a USING(node_id,sku_id) WHERE i.sold<>COALESCE(a.quantity,0)`)).rows;
    failures.push(...sold.map(row=>({violation:'SOLD_ALLOCATION',...row})));
    const allocations = (await client.query(`
      WITH held AS (SELECT o.id AS order_id,l.sku_id,sum(l.quantity) AS quantity FROM orders o
        JOIN reservation_lines l ON l.reservation_id=o.reservation_id WHERE o.state='CONFIRMED'
        GROUP BY o.id,l.sku_id),
      shipped AS (SELECT o.id AS order_id,s.sku_id,sum(s.quantity) AS quantity FROM orders o
        JOIN shipment_lines s ON s.order_id=o.id WHERE o.state='CONFIRMED'
        GROUP BY o.id,s.sku_id)
      SELECT COALESCE(h.order_id,s.order_id) AS order_id,COALESCE(h.sku_id,s.sku_id) AS sku_id,
        COALESCE(h.quantity,0)::text AS held_quantity,COALESCE(s.quantity,0)::text AS shipped_quantity
      FROM held h FULL JOIN shipped s USING(order_id,sku_id)
      WHERE h.quantity IS DISTINCT FROM s.quantity`)).rows;
    failures.push(...allocations.map(row=>({violation:'SHIPMENT_CART_QUANTITY',...row})));
    const orderFailures = (await client.query(`
      SELECT o.id AS order_id,o.state,r.state AS reservation_state FROM orders o
      JOIN reservations r ON r.id=o.reservation_id
      JOIN idempotency_records i ON i.operation=o.operation AND i.key=o.idempotency_key
      LEFT JOIN mock_provider.charges c ON c.id=o.charge_id
      LEFT JOIN mock_provider.charge_effects e ON e.charge_id=o.charge_id
      LEFT JOIN mock_provider.refunds f ON f.id=o.refund_id
      WHERE (o.state='CONFIRMED' AND (r.state<>'CONSUMED' OR i.status IS DISTINCT FROM 201 OR e.charge_id IS NULL))
         OR (o.state IN ('PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED') AND (r.state<>'RELEASED' OR i.status IS DISTINCT FROM 409))
         OR (o.state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING') AND (r.state<>'CHECKOUT_PENDING' OR i.status IS NOT NULL))
         OR (o.state IN ('PAID','REFUND_PENDING','REFUNDED') AND e.charge_id IS NULL)
         OR (o.state='REFUNDED' AND f.id IS NULL)
         OR (o.state='CONFIRMED' AND EXISTS (SELECT 1 FROM mock_provider.refunds refunded WHERE refunded.charge_id=o.charge_id))
         OR (o.state IN ('PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED') AND
             EXISTS (SELECT 1 FROM shipment_lines shipped WHERE shipped.order_id=o.id))
         OR (o.state='PAYMENT_DECLINED' AND (c.outcome IS DISTINCT FROM 'DECLINED' OR e.charge_id IS NOT NULL))
         OR (o.state='PAYMENT_FAILED' AND (c.outcome IS DISTINCT FROM 'NO_CHARGE' OR e.charge_id IS NOT NULL))
         OR (e.charge_id IS NOT NULL AND (e.amount<>o.amount OR e.order_id<>o.id))
         OR (f.id IS NOT NULL AND (f.charge_id<>o.charge_id OR f.amount<>o.amount))
         OR (i.status IS NOT NULL AND i.body->>'orderId' IS DISTINCT FROM o.id::text)`)).rows;
    failures.push(...orderFailures.map(row=>({violation:'ORDER_PAYMENT_STATE',...row})));
    const checkoutKeys=(await client.query(`SELECT i.key FROM idempotency_records i
      LEFT JOIN orders o ON o.operation=i.operation AND o.idempotency_key=i.key
      WHERE i.operation='checkout' AND ((i.status IS NULL AND o.id IS NULL) OR (i.status=201 AND o.id IS NULL))`)).rows;
    failures.push(...checkoutKeys.map(row=>({violation:'CHECKOUT_KEY_WITHOUT_ORDER',...row})));
    const providerEffects=(await client.query(`SELECT c.id AS charge_id FROM mock_provider.charges c
      LEFT JOIN mock_provider.charge_effects e ON e.charge_id=c.id
      WHERE (c.outcome='APPROVED' AND e.charge_id IS NULL)
         OR (c.outcome<>'APPROVED' AND e.charge_id IS NOT NULL)
         OR (e.charge_id IS NOT NULL AND (e.order_id<>c.order_id OR e.amount<>c.amount))`)).rows;
    failures.push(...providerEffects.map(row=>({violation:'PROVIDER_LEDGER',...row})));
    const duplicateEffects = (await client.query(`
      SELECT 'order' AS kind,reservation_id::text AS logical_id FROM orders GROUP BY reservation_id HAVING count(*)>1
      UNION ALL SELECT 'charge',order_id::text FROM mock_provider.charge_effects GROUP BY order_id HAVING count(*)>1
      UNION ALL SELECT 'refund',charge_id::text FROM mock_provider.refunds GROUP BY charge_id HAVING count(*)>1`)).rows;
    failures.push(...duplicateEffects.map(row=>({violation:'DUPLICATE_EFFECT',...row})));
    return failures;
  });
}
