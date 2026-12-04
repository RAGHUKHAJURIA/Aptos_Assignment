P1 Inventory Allocation — Consistency Contract
Read this file before implementing or editing P1. The Aptos problem statement takes precedence. Keep schema, API handlers, workers, and harness aligned with this contract. A change to an invariant, API outcome, or recovery rule requires a matching test and an explicit update here. Use this file as engineering guidance and write the submission design document in your own words.
Scope and architecture
Use Node.js and Express with two replicas sharing PostgreSQL. Docker Compose starts both replicas, the database, and a mock payment provider. PostgreSQL is authoritative for inventory, orders, reservations, idempotency, and pending work. The provider persists its own payment outcomes independently of checkout transactions. Either replica can run background jobs. Keep the generator, mock provider, load script, and invariant checker in harness/. Prioritize the assessment workflow before any UI, real payments, or hot-SKU optimization.
Inventory and transactions
- An inventory row identifies a (node_id, sku_id) pair. Use integer quantities. Merge duplicate cart lines and validate positive quantities.
- With fixed starting stock, every row satisfies sold + reserved + available = initial. All counters are nonnegative. Available includes protected stock, so sellable = available - safety_stock and available >= safety_stock. An online order can use only sellable units.
- Phase 3 checkout may sell from a different node than the original hold. For each affected row, with H units held by this cart and T units in the final shipment, require T <= available - safety_stock + H under lock and atomically apply available += H - T, reserved -= H, sold += T. Other carts' reserved units remain untouched. Confirmed shipments must match the cart's held demand per SKU; they need not match its held nodes.
- A hold moves units from available to reserved. Release reverses that movement. Confirmation consumes this cart's reserved units and may draw other sellable units using the Phase 3 delta above. Counter changes, line records, and the related state transition commit together.
- Each cart is atomic across all lines. Lock only affected inventory rows, in ascending (node_id, sku_id) order, and recheck available quantities under lock. When modifying an existing hold, take its reservation lock before inventory locks. Use the same lock order across checkout, expiry, and compensation. Keep network calls and allocation search outside stock transactions.
- PostgreSQL constraints protect nonnegative counters, safety stock, and unique identifiers. Tests also cross-check counters against hold and allocation records. A process-local mutex cannot enforce cross-replica correctness.
Reservations
POST /reservations creates a node-specific hold with a five-minute expiry measured using database time. Record the node, SKU, and quantity of each held line. Return 201 for a committed hold or 409 OUT_OF_STOCK when the whole cart cannot be held.
State	Stock ownership
HELD	The cart owns its listed stock until checkout claims it or expiry releases it.
CHECKOUT_PENDING	A durable checkout owns the hold while payment and allocation are resolved.
EXPIRED / RELEASED	Stock has returned to available once.
CONSUMED	The confirmed order has consumed the hold once.


Checkout and expiry lock the same reservation row before transitioning it. Checkout compares the deadline with current database time after locking, even if expiry cleanup is delayed. An expiry worker polls without API traffic, using bounded batches and FOR UPDATE SKIP LOCKED to process expired HELD rows. Mark expiry and release stock in one transaction. A checkout-owned hold is managed by saga recovery.
Checkout, payment, and recovery
POST /checkout claims an active reservation and creates a durable order and payment intent in one transaction. Enforce one order per reservation with a unique constraint, including requests with different idempotency keys.
Order state	Required behavior
PAYMENT_PENDING	Persist a stable charge ID before calling the provider. Reuse that ID across retries.
PAYMENT_UNKNOWN	Keep the hold. Look up the same charge ID. Continue on a confirmed charge and release on a definitive no-charge outcome. Pending, failed lookup, or an ambiguous missing record keeps reconciliation active.
PAID	Validate an allocation under stock locks. Commit shipment allocations, stock conversion, order confirmation, and final response together. The existing hold provides a feasible fallback if a proposed reassignment becomes unavailable.
REFUND_PENDING	On permanent failure after a charge, persist refund intent before contacting the provider. Reuse a stable refund ID until the provider confirms the refund, then release the hold and finalize the failure.
CONFIRMED / PAYMENT_DECLINED / PAYMENT_FAILED / REFUNDED	Persist the final response with the terminal transition. A decline releases stock in the same transaction.


Both replicas poll durable work. Claim jobs in a short transaction with an expiring lease and a claim token. Before writing a result, verify the token still owns the claim. A surviving worker reclaims expired leases. Reusing provider IDs prevents duplicate effects if a replica dies after the provider commits or if an old worker overlaps its replacement. Retry transient infrastructure failures through durable work.

The mock applies 15% declines and 5% ambiguous timeouts to new charge attempts. It must support deterministic tests for timeout with a charge, timeout without a charge, and a kill after charge but before local commit. Test outcomes must eventually become definitive at the provider.
Idempotency
Require Idempotency-Key for every public write. Claim a key using a database unique constraint scoped by operation and by caller if caller identity exists. Store a normalized request fingerprint. Reject key reuse for a different payload with a conflict.

For reservations, commit the stock update and response together. For checkout, commit the key and durable order together before any provider call. An overlapping duplicate waits for the original final response. If the HTTP connection closes, a later retry attaches to the same operation. Replay the original status and response body, including terminal business failures. Retain keys for the assessment run.
Allocation
A plan covers every SKU quantity using sellable stock plus this cart's own held units. Rank plans by fewest shipping nodes, then shortest sum of distances, counted once per shipping node, then stable node IDs for ties. Every selected node must ship at least one unit.

Phase 3 uses the explicit DEFAULT destination for existing checkout clients. The node_distances table stores finite nonnegative kilometres; migration backfills existing nodes at 100 km, and new fixtures assign a distance. A missing distance is an error. The optimizer tries at most 10,000 search states by default, returns the feasible held plan if it exhausts the budget, and reports that optimality was not proven. The worker searches outside stock transactions and revalidates under locks. A stale proposal falls back to the original valid hold; the persisted response reports only the committed shipment lines.

Use bounded, capacity-aware subset search. Try single-node plans first, then larger combinations in increasing cardinality. Prune branches that cannot cover demand. Compare equal-size feasible plans by distance. Keep a feasible incumbent so budget exhaustion still yields a valid result. A quantity-aware greedy plan can seed reservation search. The current hold seeds checkout search. Record the search bound and whether optimality was proven. At checkout, validate any reassignment under row locks and apply it atomically with the sale. If stock changes during search, fall back to the valid original hold or replan.
Harness acceptance checks
- Verify five-minute expiry without API traffic, the checkout versus expiry race, the last-unit race across two replicas, and an overlapping idempotent checkout. Use a successful payment fixture for the last-unit winner.
- Verify declines restore stock. Test both timeout outcomes, recovery after kill -9 immediately after provider success, and refund replay after a permanent post-charge failure. Check provider records and database state for duplicate charges, orders, and releases.
- Generate 5,000 shopper reservation attempts across the two replicas over 50 SKUs with about 1,200 sellable units, then send 5,000 checkout HTTP calls under a measured concurrency limit. Report pre-checkout stock rejections separately and disclose the actual mix of distinct valid-hold checkouts and same-key duplicates. Never count a shopper rejected at reservation as a valid-hold checkout. Check conservation, safety stock, and allocation for every SKU and node.
- Replay 500 random keys and compare the original status and body. Kill one replica mid-run. Check that reserved stock reaches zero by six minutes and conservation still holds with the harness's bounded payment outcomes.
- Measure split-shipment rate on the same fixtures as the printed greedy baseline. Require a rate at or below baseline, with strict improvement for Level 2. Include the one-warehouse example and a distance tie-break fixture.
