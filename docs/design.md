# Aptos P1 | design summary for owner review

**Draft:** review the explicit assumptions on page 2 before submission. This two-page design summary describes the implementation and observed local evidence; it does not claim the owner's approval.

<!-- PAGE -->
## Page 1 — Components and stock consistency

```text
Reviewer UI / curl / Postman
       | fixed same-origin proxy or direct API
       +--------------------+
       v                    v
  Express API A        Express API B
 routes/controllers   routes/controllers
 reservation + checkout workers
       |                    |
       +----------+---------+
                  v
            PostgreSQL
       app state | provider ledger
```

The reviewer console is a React/Vite client served as static files by a small Node runtime. Its fixed proxy maps only documented inventory, readiness, reservation, checkout, and order paths to the two API containers. The normal stack has no scenario mutation route. A separate test Compose profile enables guarded deterministic fixtures against a disposable test database. Browser code never controls Docker, kills a process, or resets stock.

PostgreSQL stores fulfilment nodes, SKU inventory, reservations and their exact node/SKU lines, idempotency results, orders, shipment lines, and state events. The mock provider keeps charge outcomes, charge effects, and refunds in a separate schema and commits independently from application transactions. A provider effect can therefore survive an API process crash.

For every fixed-stock row, `sold + reserved + available = initial`; counters remain nonnegative and `available >= safety_stock`. Sellable stock is `available - safety_stock`. A reservation moves quantity from available to reserved. Expiry, decline, definitive no-charge, and confirmed compensation restore the held quantity once. Payment ambiguity keeps checkout's hold protected.

Reservation planning runs before a short transaction. The transaction claims the unique idempotency key, locks planned inventory rows in ascending `(node_id, sku_id)` order, rechecks capacity, then writes the complete cart hold, lines, and response together. A stale plan retries; a verified whole-cart shortage persists a replayable 409 with no partial movement. Expiry workers on both replicas select only expired `HELD` reservations with `SKIP LOCKED`; each release locks the reservation before its canonical inventory rows.

Checkout first commits a stable order and charge ID and changes the hold to `CHECKOUT_PENDING`. Claim workers lease due orders with a fresh token in a short transaction. Provider I/O occurs after that commit. Every state transition verifies the token so an expired worker cannot apply an old result. Worker leases use PostgreSQL time; retry delays are bounded and ambiguous outcomes never become failures just because a timer elapsed.

The shared lock hierarchy is idempotency key, order, reservation, then inventory rows sorted by node and SKU. Work claiming locks an order alone and commits before later locks. Expiry takes the reservation and inventory locks but never needs order or key locks. This keeps stock ownership decisions consistent across replicas.

<!-- PAGE -->
## Page 2 — Payment, allocation, reviewer experience, and evidence

When payment is confirmed, the worker computes a proposed allocation outside stock locks. The bounded subset search ranks plans by shipment count, total distance summed once per used node, and stable node ID. Its default search budget is 10,000 states. The original hold remains a feasible fallback if the proposal becomes stale. Under the confirmation transaction, the worker verifies `PAID` and its claim token, locks the reservation and the union of held/proposed stock rows in canonical order, and validates fresh sellable capacity. For each row, with old hold `H` and shipment `T`, it applies `available += H - T`, `reserved -= H`, and `sold += T`. Shipment lines, reservation consumption, order confirmation, and the final idempotency response commit together. A permanent disabled fulfilment node enters the existing stable-ID refund flow; transient failures remain recoverable.

The provider persists its choice for each charge ID. New IDs use a 15% decline and 5% ambiguous-timeout mix; the timeout fixture can represent either an actual charge or a definitive no-charge result. A crash after provider commit causes the survivor to resubmit or look up the same ID. Provider uniqueness prevents a second logical charge. Compensation similarly persists one refund intent before provider I/O.

The normal React console displays live replica readiness and bounded inventory pages, provides reserve/checkout forms, countdown and status reads, and records exact requests in tab-scoped history for replay. The order timeline and stock values come from read-only MVC routes backed by parameterized SQL. No UI state decides payment or stock outcomes. The isolated scenario profile enables deterministic decline, ambiguity, compensation, last-unit, and W2 fixtures; real six-minute expiry, SIGKILL recovery, and the 5,000-call workload remain CLI harness operations.

**Observed local evidence (seed 41329):** 50 SKUs across 200 rows began with 1,200 sellable units. Five thousand shoppers created 426 holds; 42 were abandoned. The 5,000 checkout HTTP calls comprised 384 distinct valid-hold operations and 4,616 same-key duplicates; peak admitted concurrency was 64. The post-charge gate was verified from persisted provider and order records before SIGKILL. The survivor finished the order with one order and one charge effect. At 360.024 seconds, reserved stock and open orders were zero. Five hundred cross-replica replays matched status/body with no durable digest change. On eight feasible benchmark carts (one infeasible cart excluded), greedy split 7/8 (87.5%) and optimizer split 1/8 (12.5%); zero plans exhausted the search bound. These figures describe this local run, not a throughput promise.

**Owner review before submission:** confirm the `DEFAULT` destination and migrated-node distance assumption; shipment count taking priority over distance; disabled held nodes being the permanent compensation case; and whether the measured 64-request admission limit and 5,000-call composition suit the assessment. Private remote access and a two-hour commit cadence require evidence outside this working tree. Checkout/payment crash recovery is included; shipment search and larger-scale acceptance remain deferred beyond this project scope.
