# Aptos P1 design document

**Draft for Aman Kundal to review before submission.** This document describes the code and measured tests, and separates observed behavior from design judgments. The owner should confirm the decisions flagged on page 12. The rendered PDF has twelve pages; each page below is a deliberate section.

## Page 1 — Executive summary and scope

The system accepts carts, reserves sellable units across fulfilment nodes, charges a durable local payment mock, and converts a paid reservation into one confirmed order. Two identical Express processes share PostgreSQL. They do not coordinate with an in-memory lock. Every lasting fact that matters to recovery is in PostgreSQL: inventory counters, reservation lines, idempotency outcomes, order state, charge and refund IDs, lease tokens, and shipment lines. The payment mock uses separate database transactions so a charge can commit while the application process dies.

The project uses Node.js 22, Express, `pg`, PostgreSQL 18, and Docker Compose. `docker compose up` starts the database, a one-shot migration job, the provider, and two API replicas. Both APIs serve reservation and checkout writes and run expiry and checkout workers. The workload harness uses an isolated database and two child API processes so it can send a real SIGKILL without mounting the Docker socket.

The mandatory workflow is deliberately narrow. There is no real payment account, shipment booking API, customer catalogue, or distributed message broker. The mock price is 100 USD cents per unit. The public request shapes are `POST /reservations` with cart lines and `POST /checkout` with a reservation UUID. The acceptance runner, unit tests, and invariant checker provide evidence for correctness; performance numbers are measurements of this local configuration, not a service-level promise.

**Owner review:** confirm that this scope and the local mock match the intended assessment submission.

<!-- PAGE -->
## Page 2 — Components and request flow

```text
            shoppers / acceptance harness
                     |          |
                     v          v
                API replica 1  API replica 2
                routes/controllers/services
                reservation + checkout workers
                     |          |
                     +-----+----+
                           |
                    PostgreSQL 18
              public: stock, holds, orders,
                idempotency, shipments
              mock_provider: charge effects,
                refunds, test controls
                           ^
                           |
                    payment mock service
                 (independent transactions)
```

Compose health gates prevent the API containers from starting before the database and migrations are ready. API `/ready` checks the migrated schema and the provider readiness endpoint, rather than relying only on a live TCP socket. This makes a failing dependency visible to the load runner and reviewer.

The MVC layout keeps HTTP concerns in `src/routes`, `src/controllers`, and `src/views`. `src/models` contains the SQL that controls locks and stock. Pure cart and allocation rules live in `src/services`; provider HTTP calls live in `src/integrations`. Both replica processes run `src/workers/expiry-worker.js` and `src/workers/checkout-worker.js`. The harness contains the mock, deterministic fixtures, greedy baseline, acceptance load, and invariant checks.

The API responds with JSON, including stable business errors. A transport failure does not determine whether a checkout committed; the client retries the same key and reads the durable result. The worker may execute on either replica after the original HTTP connection closes.

<!-- PAGE -->
## Page 3 — Data model and constraints

`fulfilment_nodes` and `skus` identify stock locations and products. `inventory` has one row per `(node_id, sku_id)`, with `initial`, `available`, `reserved`, `sold`, and `safety_stock` integer counters. Database CHECK constraints enforce nonnegative values, `available >= safety_stock`, and `sold + reserved + available = initial`. The node/SKU primary key is the unit of stock locking and invariant reporting.

`reservations` stores state and a database-time expiry. `reservation_lines` records the exact original node, SKU, and held quantity. `idempotency_records` stores the operation-scoped key, normalized request fingerprint, and final HTTP status/body. Successful and failed reservation outcomes commit with the key. A checkout key is committed with an order before contacting the provider; its final result is filled in with the terminal order transition.

`orders` has a unique `reservation_id`, one stable `charge_id`, an optional stable `refund_id`, a state, due time, claim token, and lease deadline. `shipment_lines` records actual confirmed node/SKU quantities, which may differ from the held nodes. `order_events` records transitions and the claiming replica. `node_distances` stores kilometres from the explicit `DEFAULT` destination to nodes; existing callers do not need a new request field.

The mock provider keeps `charges`, `charge_effects`, and `refunds` in its own schema and commits through its own connection pool. Uniqueness on charge ID and logical order prevents a second charge effect; uniqueness on refund ID and charge ID prevents a second refund. Provider state can be inspected after an API crash. These constraints backstop the application state machine but do not replace transaction-level stock checks.

<!-- PAGE -->
## Page 4 — Reservation transaction and stock safety

The reservation API validates a nonblank `Idempotency-Key`, one to one hundred lines, positive integer quantities, and SKU syntax. Duplicate SKUs merge, totals are bounded, and normalized lines are sorted before SHA-256 fingerprinting. Equivalent carts therefore use the same idempotency fingerprint even if the JSON lines arrive in another order.

Planning initially reads sellable stock outside a transaction. A small, stable node-order planner can split a SKU among nodes. The transaction claims the unique key, locks planned inventory rows in ascending `(node_id, sku_id)` order, and verifies fresh `available - safety_stock` capacity. It moves each held unit from available to reserved, writes reservation and line rows, and stores the 201 response in one commit. The five-minute deadline is based on PostgreSQL `clock_timestamp()` after stock locks are acquired.

An incomplete cart never leaves a partial hold. On a tentative shortage, the transaction locks all candidate rows for the cart and verifies that aggregate sellable stock is still insufficient. If the earlier snapshot was stale, it rolls back and retries planning. A bounded retry budget distinguishes a verified `409 OUT_OF_STOCK` from a transient `503 RESERVATION_BUSY`. A saved shortage replays even if another fixture later adds stock.

The safety argument is local to locked rows: two replicas can both observe one sellable unit, but only one can commit the decrement after the row lock and fresh check. The database counters and reservation lines change together. The last-unit regression sends competing requests to different replicas and asserts one held unit, one success, and one shortage.

<!-- PAGE -->
## Page 5 — Expiry and idempotency

Each replica polls for expired `HELD` rows without requiring API traffic. A sweep processes a bounded batch. Each reservation release has its own transaction: claim one expired row with `FOR UPDATE SKIP LOCKED`, take its reservation lock, lock its inventory lines in canonical order, return reserved units to available, and mark the reservation `EXPIRED`. Another worker skips a locked reservation and a later sweep can recover after a worker restart. The transaction never releases a checkout-owned `CHECKOUT_PENDING` hold.

Idempotency is coordinated by the database primary key `(operation, key)`. A simultaneous duplicate waits on the first insert's unique-key conflict. After the first commit, it compares fingerprints and returns the stored status/body; after rollback, another caller can claim the key. A different normalized payload gets `409 IDEMPOTENCY_CONFLICT`. Reservation and checkout keys have separate operation scopes, and the assessment API has no caller identity. Keys are retained for the run.

Checkout duplicates attach to one durable order. While work is pending, the HTTP handler polls with short pool queries and sleeps without keeping a transaction, row lock, or dedicated database client. If its 25-second wait expires, the response is a retryable 503 and the order continues. A later same-key request can retrieve the terminal response, even after the original reservation has become consumed or released.

The acceptance replay test samples 500 distinct completed write keys with a seeded random draw and compares full status and body across replicas. It also compares a durable-state digest before and after replay at a stable interval. Separate regression tests cover a genuinely overlapping duplicate, a changed-payload conflict, and two keys racing for one reservation.

<!-- PAGE -->
## Page 6 — Checkout and payment boundaries

Checkout first claims its key and locks the reservation in a short PostgreSQL transaction. It checks that the hold is still `HELD` and compares the five-minute deadline with current PostgreSQL time after acquiring that lock. The same transaction inserts one `PAYMENT_PENDING` order with a stable charge ID and immediate durable work, and transitions the reservation to `CHECKOUT_PENDING`. The unique order-per-reservation constraint prevents another checkout key from making a second order.

After that commit, a worker claims one due order with `FOR UPDATE SKIP LOCKED` and persists a fresh claim token and database-time lease. It then calls the provider outside any stock transaction. The mock decides each new charge ID once: 15% decline, 5% response ambiguity, and 80% normal approval. An ambiguous response can follow either a real charge or a durable no-charge decision. The provider persists its decision and effects before delaying its response. A missing lookup record is ambiguous, not proof of no charge.

The worker writes the provider result only after checking the claim token, state, and unexpired lease under the order lock. Approval advances to `PAID`. Decline or definitive no charge releases the hold and stores a terminal business response. Pending lookups, missing records, and temporary errors keep the hold and schedule another check. The five-minute cart expiry does not release a checkout-owned hold while payment is unresolved.

**Commit boundaries:** (1) claim checkout and create durable intent; (2) provider independently commits charge or no-charge; (3) application commits payment-state transition; (4) terminal stock/shipment transaction. No network call occurs inside stock locks.

<!-- PAGE -->
## Page 7 — Recovery and compensation

Both replicas poll the same durable due-work table. A claim lease lasts ten seconds by default and uses PostgreSQL time. Only free worker slots claim rows. If a process dies, the lease expires and the other replica can take a fresh token. A stale worker cannot overwrite the new owner's result because every transition verifies its token and expected state. Retry delays are bounded and persisted as `due_at`; an ambiguous payment has no timer or retry-count path to a false failure.

Stable provider IDs address the dangerous gap between external and local commits. If the provider records a charge and the API dies before writing `PAID`, the surviving worker resubmits the same `charge_id`. The provider resolves the existing record instead of charging again. The deterministic crash test inserts a test-only gate after provider commit, reads the provider effect and still-`PAYMENT_PENDING` order, sends SIGKILL to the recorded owner, and verifies survivor confirmation with one order and one charge effect. The full load repeats this during traffic and keeps the survivor alone through the cleanup deadline.

A permanently disabled held fulfilment node is the defined post-charge failure. The application first commits `REFUND_PENDING` with a stable refund ID. The provider then records one refund independently. Lost refund responses lead to reuse of that ID. When the refund is confirmed, the application releases the hold and stores a terminal `REFUNDED` response in one transaction. Transient stock or database failures do not trigger compensation; they leave recoverable `PAID` work.

The outcome ledger and `order_events` make a crash reviewable by order ID, replica, charge ID, lease, transition, and retry reason.

<!-- PAGE -->
## Page 8 — Fulfilment search

The Phase 3 optimizer is a pure JavaScript function. It receives normalized cart demand, candidate node capacities, finite nonnegative distances, and the cart's existing held lines as a feasible incumbent. For each node/SKU, usable capacity is `available - safety_stock + this cart's own held quantity`. Another cart's reserved units are absent from available and cannot be borrowed.

Plans are ranked lexicographically: fewer shipping nodes; then shorter sum of kilometres counted once per used node; then sorted node IDs. Every requested SKU quantity must be assigned exactly, splitting across nodes when necessary. For a fixed selected subset, each SKU is distributed to the nearest eligible selected node, then stable ID. Only nodes that actually ship positive quantities count in the score.

Search tests one-node plans first and grows subset size up to the best known shipment count. A branch is pruned only when its selected and remaining nodes cannot cover a SKU or its size cannot improve the incumbent. It does not materialize all combinations. The unrestricted space is exponential in the number of candidate nodes; the default state budget is 10,000. If the budget ends before proof, the function returns the best feasible plan seen and `optimalityProven: false`. A test can pass a smaller budget to verify this behavior.

The W1/S7/W2 example shows the objective: W1 at 10 km has A/B, S7 at 5 km has C, and W2 at 40 km has A/B/C. W2 alone wins because one shipment outranks two, even though its distance is greater. The greedy benchmark uses the same carts and raw stock snapshots and draws each SKU from nearest nodes first.

<!-- PAGE -->
## Page 9 — Terminal allocation transaction

After an order reaches `PAID`, the worker reads candidate stock and computes a proposal without stock locks. The proposal may be stale immediately. The terminal transaction therefore begins by locking the checkout key and order, verifying state and claim token, then locking the reservation. It locks the union of held and proposed inventory rows in ascending `(node_id, sku_id)` order and reads their current counters. This order is compatible with reservation creation, expiry, and refund release.

For each row, let `H` be this reservation's original hold and `T` the quantity in the final shipment. Fresh validation requires `T <= available - safety_stock + H`. The update is `available += H - T`, `reserved -= H`, and `sold += T`. This releases unused old holds, sells stock on new nodes, and leaves other reservations' counters untouched. It also checks exact per-SKU cart totals. A stale proposal falls back to the valid original held plan. A transaction exception rolls back all deltas, shipments, state, and idempotency result; the order remains `PAID` for retry.

In the same commit, the transaction writes shipment lines, marks the reservation `CONSUMED`, marks the order `CONFIRMED`, and stores the 201 response. The response describes only those committed lines, not the earlier snapshot's plan or optimality proof. Tests cover a node shared by old and new plans, intervening capacity removal, two paid carts competing for a better unit, and an injected shipment-write failure before commit.

The invariant checker verifies sold counters against confirmed shipments per node/SKU and confirmed shipment quantities against original cart demand per SKU. The targeted contention test provides the temporal evidence that a final balance alone cannot provide.

<!-- PAGE -->
## Page 10 — Acceptance workload method

The full acceptance command requires all 45 regressions first, then creates a distinct generated test database. It seeds 50 SKUs across four nodes. For each SKU, S1 has initial 6 and safety 2, S2 has 10/2, W1 has 8/2, and W2 has 8/2. Thus there are 200 inventory rows, 1,600 initial units, 400 protected units, and exactly 1,200 initially sellable units. Distances are explicit in kilometres. The harness records the queried starting row values, not just a calculated total.

A seeded pseudo-random generator creates 5,000 shoppers with one to three distinct SKU lines and quantities one to three. Sixty-five percent of SKU draws target ten popular SKUs, creating real contention. Reservation attempts use both replicas and a bounded client concurrency. The runner records verified stock rejections separately. It leaves a subset of successful holds abandoned for the five-minute expiry worker.

It then issues exactly 5,000 initial checkout HTTP calls. One distinct checkout is made for each non-abandoned hold; remaining calls are concurrent same-key duplicates of those valid holds. That composition is explicit in the result, avoiding the false claim that all 5,000 shoppers had sellable stock. Admission concurrency is bounded and measured, and retries after a dead connection or transient 503 are counted separately. Request counts per replica, status classes, latency percentiles, duration, and unresolved operations are recorded.

The run inserts a durable post-charge gate for one paid cart, waits for persisted evidence while checkout traffic is active on both replicas, kills the owning replica before the claim lease expires, then routes new traffic to the survivor. It records the kill timestamp and does not create another hold afterward.

<!-- PAGE -->
## Page 11 — Acceptance evidence and reproducibility

The full runner waits until six minutes after the actual kill while the surviving replica alone handles expiry and checkout recovery. It prints periodic reserved-stock progress. At the deadline, it requires zero reserved units, no open orders, and a passing repeatable-read invariant snapshot. It reports active reservation ages, order states, leases, and retry reasons if cleanup fails. It never rewrites expiry deadlines or clears counters to satisfy the check.

After the six-minute check, it restarts the killed replica and selects 500 distinct completed keys with a seeded sample. Reservation and checkout success and business-failure classes are represented where available. Each original request is replayed against the other live replica. A mismatch names the key. A before/after digest of inventory, holds, orders, shipments, idempotency outcomes, charges, charge effects, and refunds checks for extra effects in a stable interval.

Run the complete suite with `docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance`; run short regressions with the `tests` service. Generated `verification/acceptance-results.json` records settings, per-row seed inventory, statuses, concurrency, latency percentiles, recovery, cleanup, and replay counts. `verification/operation-ledger.json` stores every logical key, request, initial terminal status/body, and IDs. These bulky outputs are intentionally excluded from the submission archive.

**Measured final run:** All 45 regressions passed. Five thousand reservation requests produced 426 holds and 4,574 verified stock shortages; 42 holds were abandoned. The 5,000 initial checkout calls comprised 384 distinct valid-hold operations and 4,616 same-key duplicates, with peak admission concurrency 64. Thirty-three calls reached the survivor and 32 the killed replica before the kill. Thirty-one dropped connections were retried separately. At 360.024 seconds after SIGKILL, reserved units and open orders were both zero. All 500 sampled replays matched status and body, and the durable-state digest did not change. The crash order had one charge effect, one confirmed order, and the expected two shipped units. The benchmark split rates were greedy 7/8 and optimized 1/8. Payment outcome counts vary because the normal mock samples outcomes for new charge IDs. The README records detailed counts and percentiles; no throughput target is inferred from this local run.

<!-- PAGE -->
## Page 12 — Limits, deferred scope, and owner review

The fixed `DEFAULT` destination and seeded node kilometres make allocation reproducible; they are not a customer routing service. The node-specific reservation planner uses stable order rather than shipment optimization because Phase 3 optimizes after payment while preserving a feasible original hold. The bounded subset search can return a feasible but unproven plan; it does not spend unlimited CPU in the checkout worker. A more complete system could cache candidate capacities or use a stronger exact search for large carts, but it would retain under-lock revalidation.

The local payment provider is durable for this assessment yet shares a PostgreSQL server with the application through an independent schema and pool. A real provider would need authentication, transport security, external reconciliation, and observability across independent infrastructure. A sustained ambiguous provider outage intentionally retains checkout-owned stock; an operator alert and manual resolution policy would be needed in production. No payment deadline is allowed to invent a no-charge result.

The load runner caps concurrent client requests and has finite retries and timeouts. Its numbers measure this configuration only. The 5,000 checkout calls include documented duplicates because roughly 1,200 sellable units cannot support 5,000 unique successful holds. A future workload could add a larger stock profile and independent load hosts. The benchmark's fixture pack is small and deterministic; it establishes the required split-rate comparison, not a universal shipping-cost guarantee.

**Owner review before submission:** confirm (1) the default destination and 100 km migrated-node assumption, (2) shipment count before distance as the business priority, (3) treating a disabled held node as permanent compensation even if alternative stock exists, (4) the 5,000-call composition and measured admission limit, and (5) whether the private repository and two-hour commit cadence requirement needs separate evidence. This document reports implementation facts and flags these judgments for the owner's reasoning; it does not assert owner approval.
