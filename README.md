# Aptos P1 — Omnichannel reservations, checkout, and allocation

Two Express API replicas share PostgreSQL inventory, reservations, durable checkout orders, and idempotency records. Both run expiry and checkout recovery workers. A separate local payment mock persists its own outcomes in the `mock_provider` schema through independent commits. Allocation searches for fewer, closer shipment nodes after payment while retaining the original hold as a safe fallback. The full 5,000-call acceptance runner is in `harness/`.

## Run with containers

Prerequisite: a Docker Compose v2-compatible runtime running Linux containers. No host Node.js, PostgreSQL, cloud account, or API keys are required. The first build needs internet access to pull images and npm packages.

```sh
docker compose up --build
```

That one command starts PostgreSQL, migrations, the durable payment mock, the repeat-safe demo seed, both API replicas, and the reviewer UI. The APIs wait for the seed to complete; the seed waits for PostgreSQL, migrations, and payment readiness. The migration and seed services exiting successfully is expected. Migrations are tracked in `schema_migrations` and serialized by a transaction-scoped advisory lock. Migration 003 adds distances and backfills existing nodes without resetting stock or orders. The seed inserts missing demo rows only; it never resets inventory, reservations, or orders. Neither PostgreSQL nor payment publishes a host port.

Once `docker compose` reports that the APIs and reviewer are healthy, use:

```sh
curl http://localhost:3001/ready
curl http://localhost:3002/ready
```

Both readiness requests return `200 {"ready":true}` after confirming migration 003 and the provider's readiness. An unavailable database, incomplete migration, or unavailable provider returns `503 {"ready":false}`. PostgreSQL has no published host port. API ports are bound to localhost.
`API1_PORT` and `API2_PORT` can override the default host ports 3001 and 3002 for a second Compose project. For example, set them to 3101 and 3102 before `docker compose -p aptos-clean up --build -d`; the container ports remain 3000.

This working copy has an ignored local `.env` setting API ports to 3401 and 3402 because the earlier demo project is already using 3001 and 3002. The reviewer reads these build-time port values too, so its direct curl and replica labels stay accurate. A fresh checkout without this local override uses the documented default ports.

The React reviewer console is at **http://localhost:3100**. Direct replica APIs remain available at **http://localhost:3001** and **http://localhost:3002**. Override the UI host port with `REVIEWER_PORT`. The console uses fixed same-origin proxy paths `/api/a` and `/api/b`; these map only to the two configured API containers and the documented API routes.

The replica ports serve JSON APIs. Their bare `/` routes identify Replica A or B and list the main API paths; they do not serve the reviewer UI. Use `/ready` or `/inventory` for a direct API response. In this working copy, the replica ports are 3401 and 3402 because of the local `.env` override.

The automatic seed creates NODE-A and NODE-B, with SKU-A and SKU-B. NODE-A has three SKU-A units, two protected by safety stock; NODE-B has ten, one protected. It also seeds their DEFAULT destination distances. Seeding again preserves existing inventory and reservations. To run it manually after startup, use `docker compose run --rm seed`; that remains safe to repeat.

Create a reservation, then replay it through the other replica (POSIX shell examples):

```sh
curl -i http://localhost:3001/reservations \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-cart-1' \
  -d '{"lines":[{"skuId":"SKU-A","quantity":2},{"skuId":"SKU-B","quantity":1}]}'

curl -i http://localhost:3002/reservations \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-cart-1' \
  -d '{"lines":[{"skuId":"SKU-B","quantity":1},{"skuId":"SKU-A","quantity":2}]}'
```

The `201` body contains `reservationId`, an ISO UTC `expiresAt`, and `lines` with `nodeId`, `skuId`, and `quantity`. Replay returns the same JSON values, ID, and deadline. JSON object member order is not significant.

Copy that reservation ID into checkout before its five-minute deadline, then replay through the other replica:

```sh
curl -i http://localhost:3001/checkout \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-checkout-1' \
  -d '{"reservationId":"REPLACE-WITH-RESERVATION-UUID"}'

curl -i http://localhost:3002/checkout \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-checkout-1' \
  -d '{"reservationId":"REPLACE-WITH-RESERVATION-UUID"}'
```

Approval returns `201 {"orderId":"...","shipments":[{"nodeId":"...","skuId":"...","quantity":2}]}`. Normal demo payments have the assessment's random decline/ambiguity mix, so a terminal business failure is also possible. Replay always returns the original terminal result.

## Reviewer console walkthrough

Open **http://localhost:3100** after `docker compose up --build`. The header checks readiness through both replicas. Start at Reserve & Checkout, search `SKU-A`, add a quantity, and reserve on Replica A. The console displays the request key, reservation ID, held node/SKU lines, database expiry countdown, and live stock. Select Replica B for checkout; the persisted order state, payment result, shipment allocation, and state events appear below. The entire normal walkthrough takes under a minute. The countdown is informational; the database worker releases expired holds.

Inventory shows all rows with server-side search and 100-row pages. It refreshes only while the page is visible and has a manual refresh. API Explorer offers readiness, inventory, reservation, and checkout templates; it restricts paths to supported API routes, copies a direct API curl command or JSON body, and can replay the same method/body/key through the other replica. Request history is kept in the current browser tab only.

The console adds read-only endpoints `GET /inventory?limit=100&offset=0&q=SKU-A`, `GET /reservations/{uuid}`, and `GET /orders/{uuid}`. Inventory returns initial, available, safety stock, sellable, reserved and sold counters plus a database refresh timestamp. Reservation and order views read persisted state, expiry, held lines, shipments, and checkout events. Inventory accepts optional `nodeId` and `skuId`; `limit` is capped at 200, `offset` at 100,000, and invalid filters return a documented 400 JSON error. Order and reservation reads return 404 for unknown UUIDs and never expose provider credentials or test-control records.

For a repeatable browser smoke against the ordinary demo (without enabling test controls), run the command below after starting and seeding Compose. It launches a temporary Playwright container on the same Compose network, reserves `SKU-A` through Replica A, then checks out through Replica B:

```sh
docker compose -p aptos-p1-demo -f compose.yaml -f compose.ui-smoke.yaml run --build --rm ui-smoke
```

In Windows PowerShell, use `curl.exe` (PowerShell's `curl` alias is different). For example:

```powershell
curl.exe -i http://localhost:3001/reservations `
  -H "Content-Type: application/json" `
  -H "Idempotency-Key: ps-cart-1" `
  --data-raw '{"lines":[{"skuId":"SKU-A","quantity":1}]}'

curl.exe -i http://localhost:3002/checkout `
  -H "Content-Type: application/json" `
  -H "Idempotency-Key: ps-checkout-1" `
  --data-raw '{"reservationId":"PASTE-RESERVATION-UUID"}'
```

In Postman, use `POST http://localhost:3001/reservations`, add `Content-Type: application/json` and `Idempotency-Key` headers, then use the documented cart JSON. Copy the returned reservation UUID into `POST http://localhost:3002/checkout` with a new idempotency key. `GET http://localhost:3001/inventory` and the reservation/order status routes are also available directly.

### Guided deterministic scenarios

Successful checkout, abandoned holds, safety stock, cross-replica replay, and ordinary randomized payment outcomes use the normal stack and its real endpoints. The normal payment mock chooses its assessment outcomes randomly. To enable deterministic decline, both ambiguity cases, last-unit approval, refund compensation, and the W1/S7/W2 inventory fixture, launch a separate guarded scenario project:

```sh
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml up --build -d reviewer
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml run --rm review-seed
```

Open **http://localhost:3110**. The scenario project uses a disposable test database and mounts test controls only on its API services. `harness/seed-review.js` adds dedicated REVIEW fixtures without truncating or resetting inventory. Scenario controls are a test-only route that exists only with `SCENARIO_FIXTURES=1` and a database named `aptos_phase1_test` or its generated suffix; it is absent from the ordinary compose project. Permanent-failure walkthroughs use their own `REVIEW-COMP` SKU and node, and reset only that reservation's held nodes before applying the fault so another cart is unaffected. UI actions still create reservations and checkouts through the real public routes. The timeout scenarios hold provider lookup pending until you click Resolve, making PAYMENT_UNKNOWN and its protected reservation visible. The abandonment walk-through requires waiting for the normal five-minute TTL. Stop or reset only this disposable scenario project with:

```sh
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml down --volumes
```

Replica SIGKILL and 5,000-call load are deliberately CLI-only; their buttons show exact commands and recorded results. `docker compose -p aptos-p1-tests -f compose.test.yaml -f compose.ui-test.yaml run --build --rm playwright` runs browser tests against Compose, including checkout, inventory, replay, decline, payment ambiguity, refund, W2 allocation, mobile navigation, and unavailable-replica display. Backend regressions remain independent: `docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests`.

### Phase 3 allocation

Existing checkout requests use destination `DEFAULT`; no new API field is required. `node_distances` stores finite, nonnegative kilometres for each destination and node. Migration 003 explicitly gives preexisting nodes 100 km. On a clean database, the demo seed sets NODE-A to 10 km and NODE-B to 40 km; rerunning the seed preserves an existing distance. New fixture nodes must receive distances. A missing distance is an error, never zero.

After payment is confirmed, `src/models/allocation-model.js` reads an unlocked snapshot. Usable capacity at a node and SKU is `available - safety_stock + this cart's held quantity`, so another cart's reservation is excluded. `src/services/allocation-service.js` tries single nodes first, then larger subsets. It ranks valid plans by shipment count, sum of distance once per used node, and node IDs in UTF-8 order. For a fixed subset, it distributes each SKU to the nearest node first, then stable ID. Each selected node must ship at least one unit. The incumbent is always the existing hold. The default 10,000 explored-state bound caps a search whose unrestricted worst case is exponential in candidate nodes; a test may pass a smaller `maxStates`. There is no separate wall-clock cutoff. A bounded result reports `optimalityProven: false` and still contains a feasible plan. The server does not expose snapshot proof as a property of a later committed plan.

The worker proposes a plan outside stock locks. In `src/models/checkout-model.js`, the PAID transaction checks its lease token, locks the reservation, and locks the union of held and proposed stock rows in `(node_id, sku_id)` order. It rechecks fresh capacity. A stale proposal falls back to the original hold; a transaction error rolls back and leaves PAID work recoverable. The stored checkout response names the rows actually sold. Compensation remains for a permanently disabled held fulfilment node.

For example, a cart holds A at N1 and N2 and B at N1. If W can supply A and is closer than N2, confirmation can keep N1's A and B, release N2's A, and sell W's A. For each row, with original cart hold `H` and final shipment `T`, the single transaction applies `available += H - T`, `reserved -= H`, `sold += T`, after checking `T <= available - safety_stock + H`. Other carts' holds stay reserved. The invariant checker compares confirmed shipments with original cart demand per SKU and with sold counters per node and SKU.

Run the deterministic comparison without a database or network service:

```sh
docker run --rm -v "$PWD:/app" -w /app node:22.22.0-bookworm-slim node harness/compare.js
```

Or run `npm run compare` with local Node 22. It prints feasible and excluded fixture counts, split-shipment numerator/denominator/rate, total shipment count, total distance in km, and budget-limited searches. The pack includes the W1/S7/W2 example, agreement with safety stock, equal-count distance, multi-unit capacity, and an explicitly excluded infeasible cart. The greedy planner takes each SKU in stable order from the nearest eligible nodes. Both planners derive usable capacities from the same raw available and safety-stock snapshot and receive independent copies. The full container regression and acceptance commands below also test this comparison.

To stop while retaining data:

```sh
docker compose down
```

To **delete this project's disposable demo data** and start over:

```sh
docker compose down --volumes
docker compose up --build
```

## Quick regression and full acceptance checks

The standalone test Compose file uses a separate project, database, credentials, and temporary database storage; it publishes no ports and does not mount the demo data volume.

```sh
docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests
docker compose -p aptos-p1-tests -f compose.test.yaml down --volumes
```

The first command returns the suite's exit status. It starts the migrated database, durable payment mock, and both replicas, then runs the built-in Node test runner and invariant checker, including the real process-kill recovery test. Run the cleanup command after collecting the result. Do not combine the normal and test Compose files with multiple `-f` arguments.

The UI has separate local build and helper tests (`cd ui && npm ci && npm run build && npm test`). Run the deterministic browser scenarios in a dedicated isolated project; reset only that disposable test project before and after the run so every scenario starts with fresh fixtures:

```sh
docker compose -p aptos-p1-ui-tests -f compose.test.yaml -f compose.ui-test.yaml down --volumes
docker compose -p aptos-p1-ui-tests -f compose.test.yaml -f compose.ui-test.yaml run --build --rm playwright
docker compose -p aptos-p1-ui-tests -f compose.test.yaml -f compose.ui-test.yaml down --volumes
```

To smoke-test the ordinary seeded demo UI, start the main stack with `docker compose up --build`, then run `docker compose -p aptos-p1-demo -f compose.yaml -f compose.ui-smoke.yaml run --build --rm ui-smoke`. This single browser test reserves through Replica A and checks out through Replica B; a normal payment decline is accepted as a valid terminal outcome.

On 2026-12-04, the reviewer UI verification passed: `npm ci`, `npm run build`, and `npm test` (4 UI helper tests); the isolated Compose browser suite passed 10/10 scenarios with no uncaught page errors or unexpected console errors; and the ordinary-stack Compose browser smoke passed 1/1. The backend regression suite passed 48/48 after adding the three read-endpoint tests. A fresh one-command `docker compose up --build -d` started PostgreSQL, migrations, payment, the automatic seed, both APIs, and the reviewer. This workspace uses API ports 3401/3402 and UI port 3100 to coexist with the earlier demo. Both APIs and the UI were healthy; a repeated startup reran the seed while preserving a live held reservation; the invariant checker passed. A direct API walkthrough reserved on A and checked out on B to a `CONFIRMED` order. The recorded 5,000-call acceptance figures below are from the earlier Phase 4 run and are labeled as recorded results; the full 5,000-call/six-minute acceptance workload was not rerun as part of this UI change.

Run only the synchronized provider-commit/SIGKILL recovery check with `docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests npm run verify:crash`. Run Phase 1, 2, or 3 checks with `npm run verify:phase1`, `verify:phase2`, or `verify:phase3` after `tests` in the same Compose command.

The complete acceptance command is:

```sh
docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance
docker compose -p aptos-p1-accept -f compose.test.yaml down --volumes
```

The first command runs the regressions, creates its own generated test database, executes the 5,000-shopper reservation wave and 5,000 checkout HTTP calls, kills one API process at a proven post-charge gate, waits six real minutes from that kill, checks zero reserved stock and all invariants, restarts the replica, and replays 500 keys. Any failed count, deadline, recovery, replay, dependency, or invariant check makes it exit nonzero. The command writes `verification/acceptance-results.json` and `verification/operation-ledger.json`; these generated files are ignored by Git and excluded from the ZIP. Cleanup removes only the named disposable Compose project. Normal demo data is untouched.

The seed is fixed at 41329. Fifty SKUs have four stock rows each: S1 has 6 initial/2 safety, S2 10/2, W1 8/2, and W2 8/2. The starting totals are 1,600 initial, 400 protected, and **1,200 sellable** units. The runner records all 200 queried node/SKU values. Sixty-five percent of SKU draws target ten popular SKUs. Carts contain one to three distinct SKUs and one to three units per line. Client admission limits are 40 reservation calls, 64 checkout calls, and 40 replay calls at once; the report records the peaks reached. Each request has a 30-second network timeout and at most five extra attempts with 100 ms to 1 s exponential client backoff. Extra attempts and transport failures are counted separately from the 5,000 initial checkout calls.

Stock limits mean most shoppers cannot reserve a cart. The runner counts reservation rejections separately, then issues one unique checkout per non-abandoned successful hold and fills the 5,000-call wave with concurrent same-key requests against those valid holds. This composition is printed as originals versus duplicates. No rejected shopper is counted as a successful hold. A subset of holds is abandoned for the normal five-minute expiry path; hold creation ends before the kill. The survivor alone runs through the six-minute deadline. Forced charge and no-charge ambiguity fixtures exercise reconciliation through the same worker path. Replay happens after cleanup, when a stable durable-state snapshot can be compared before and after.

The suite uses unique fixture namespaces and never truncates tables or resets reviewer rows. Fixture mutations require both `PHASE1_TEST=1` (the existing guard name is retained) and a database named `aptos_phase1_test` or `aptos_phase1_test_<alphanumeric suffix>`. Tests are sequential, have a finite 120-second file timeout, bounded HTTP requests, and bounded polling. They can be rerun against the same test database. The crash test creates and removes only its own randomly named test database; the test database role needs CREATEDB (provided by the test Compose configuration).

Coverage includes readiness; validation; duplicate normalization; multi-SKU and split-node holds; safety stock; atomic shortage; the cross-replica last-unit race; sequential and deliberately overlapping replay; rollback handoff; stale-plan fallback; locked shortage revalidation; exhausted retries; durable failure replay; database constraints; five-minute database deadlines; automatic and repeated expiry; killed-creator recovery and restart replay; failure rollback after a stock write; worker failure/retry/drain behavior; and the checker's diagnostic nonzero exit. Tests move only their own fixture deadlines into the past; the production five-minute TTL is unchanged.

Phase 2 additionally tests approval, decline, both timeout outcomes, lookup failures and ambiguous missing records, checkout ownership past cart expiry, overlapping keys and dropped HTTP callers, competing checkout keys, stale claim fencing, multi-node confirmation rollback, provider ID conflicts, and compensation with a lost refund response.

Phase 3 adds pure search checks against an exhaustive reference, a budget fallback, distance/tie tests, a safety-stock and own-hold snapshot, real PostgreSQL reassignment and rollback tests, stale proposal fallback, two paid orders contesting one better node, and the printed greedy comparison.

`test/recovery.test.js` starts exactly two APIs and a separate provider against an owned test database. A test-only gate writes a durable marker after charge commit but before the worker applies the result. The test checks that marker, the charge ledger, and the still-PAYMENT_PENDING order, then sends SIGKILL to the recorded owner. PostgreSQL, payment, and the other API stay running. The survivor waits for the real lease to expire, safely resubmits the same charge ID, and confirms once. The test prints `CRASH PROOF` from persisted records: owner/token, final stock, provider submission/effect counts, and the survivor's order events. It is synchronized on database evidence, not a timed sleep. No Docker socket is exposed to the test container. The original Phase 1 killed-creator expiry test is also retained.

With local Node/PostgreSQL and the test environment below, `npm run verify:phase1` selects Phase 1, `npm run verify:phase2` selects checkout/recovery, and `npm run verify:phase3` selects allocation and comparison. `npm test` and `npm run verify` run all three groups. The verifier starts a provider and two API processes if external URLs are not supplied.

Check the running demo database without modifying it:

```sh
docker compose run --rm check
```

The checker uses one repeatable-read snapshot across the application and provider schemas in the same database. It verifies conservation, safety stock, reserved quantities against HELD/CHECKOUT_PENDING lines, sold quantities against confirmed shipments, confirmed per-SKU shipment demand against held cart quantities, one order per reservation, checkout outcome/state consistency, and charge/refund effects. It prints affected node/SKU identifiers for stock violations and exits 1 on violations or database errors. The Phase 1 stale-plan fixture simulates capacity removal by reducing initial/available together rather than inventing a sale with no order.

## API and transaction behavior

Requests contain only `lines`, with 1–100 entries. Each entry contains only `skuId` (1–100 ASCII letters, digits, underscores, or hyphens) and `quantity` (positive integer). Duplicate SKUs merge; each merged total must be at most 2,147,483,647. The body limit is 32kb. Unknown SKUs are a stock shortage. An `Idempotency-Key` must be nonblank and at most 200 characters.

Errors use `{"error":{"code":"...","message":"..."}}`:

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | INVALID_REQUEST | Invalid key, JSON, fields, cart, or quantity; no key claimed |
| 409 | OUT_OF_STOCK | Verified whole-cart shortage; stored for replay |
| 409 | IDEMPOTENCY_CONFLICT | Key already belongs to a different normalized cart |
| 503 | RESERVATION_BUSY | Five stale-plan/serialization retries exhausted; retry the same key |
| 503 | SERVICE_UNAVAILABLE | Unexpected database or request failure; retry the same key |
| 404 | NOT_FOUND | Unknown route |

Idempotency is scoped to the `reservations` operation. There is no caller identity in Phase 1; keys are global within that operation and retained for the assessment run. The normalized cart is sorted before SHA-256 fingerprinting. PostgreSQL's unique constraint coordinates replicas: an overlapping insert waits; after commit it reads the original outcome, and after rollback it may claim the key. Stock, reservation lines, and the response commit together. A replay does not create or extend a hold, including replay after expiry. A saved shortage remains a shortage even if stock later becomes available. Very long lock waits can reach the 15-second database statement timeout and return a retryable 503.

Planning uses stable node ID order and sellable capacity (`available - safety_stock`) outside the transaction. It can split a SKU across nodes. The transaction claims the key, locks planned stock in ascending `(node_id, sku_id)` order using matching JavaScript/SQL C ordering, and revalidates capacity. Stale plans roll back and replan up to five times. Before saving a shortage, it locks all existing candidates for the requested SKUs in the same order and verifies their total capacity. If capacity appeared, it retries. This prevents a stale selected node or negative snapshot from causing a false shortage. Inventory topology is provisioned through fixtures; there is no concurrent stock-row creation API in Phase 1. Shipment-count optimization occurs at checkout, after payment.

The database enforces `sold + reserved + available = initial`, nonnegative counters, and `available >= safety_stock`. A hold moves available to reserved. Reservation expiry is set from PostgreSQL `clock_timestamp()` after stock locks are obtained. Each worker processes at most 50 expired holds per sweep, waits one second between completed sweeps, and never overlaps its own sweeps. It claims one expired HELD reservation with `FOR UPDATE SKIP LOCKED`, locks its stock in canonical order, releases stock, and marks EXPIRED in one transaction. Each hold has its own transaction. Failures are logged and retried on the next sweep.

Checkout preserves the same reservation-before-inventory lock order, checks database time after locking, and takes ownership through CHECKOUT_PENDING. The expiry worker continues to release only HELD rows. No payment calls occur inside stock transactions.

On SIGTERM/SIGINT, the server stops accepting connections and scheduling both workers, drains HTTP and worker transactions, and then closes the pool once. Unexpected errors are logged server-side; database details are omitted from HTTP errors.

## Durable checkout and recovery

`POST /checkout` accepts only a UUID `reservationId`, normalized to lowercase before fingerprinting. Keys are scoped by operation (`checkout` versus `reservations`), with no caller identity in this assessment. A reservation can have only one order even under different keys. A same-key replay is resolved before checking the reservation's current state.

| HTTP | Checkout outcome | Meaning |
| --- | --- | --- |
| 201 | CONFIRMED | Body contains orderId and actual committed shipment lines |
| 400 | INVALID_REQUEST | Invalid key or reservation UUID; no durable operation |
| 409 | IDEMPOTENCY_CONFLICT | Same key, different normalized reservation ID |
| 409 | RESERVATION_NOT_FOUND | No such reservation |
| 409 | RESERVATION_EXPIRED | Deadline passed or expiry already won |
| 409 | RESERVATION_CLAIMED | Another checkout key already owns/finalized this reservation |
| 409 | PAYMENT_DECLINED | Provider declined; hold released |
| 409 | PAYMENT_FAILED | Provider definitively did not charge; hold released |
| 409 | REFUNDED | Permanent fulfilment failure; refund confirmed and hold released |
| 503 | CHECKOUT_PENDING | HTTP wait limit reached; durable work continues, retry same key |
| 503 | SERVICE_UNAVAILABLE | Transient infrastructure failure; retry same key |

Business failures use the existing JSON error envelope; payment failures also include `orderId`. New-operation business outcomes are stored for replay. A payload conflict does not overwrite the original key. Pending/503 responses are not stored as final outcomes.

Three explicit boundaries make the saga recoverable:

1. `src/models/checkout-model.js:claimCheckout` claims the unique key, locks the reservation, checks current database time, inserts PAYMENT_PENDING with a stable charge ID, and changes the hold to CHECKOUT_PENDING in one transaction. The mock price is 100 USD cents per unit, persisted on the order. No catalog/payment integration is required.
2. `src/models/checkout-model.js:claimWork` commits a lease/token claim before `src/workers/checkout-worker.js` calls `src/integrations/payment-client.js`. Provider calls run with no transaction or checked-out client. `src/models/checkout-model.js:applyResult` checks the token, expected state, and unexpired lease under the order lock before changing state.
3. In PAID, the worker computes a candidate allocation before `applyResult`. The terminal transaction locks the reservation and canonical union of held/proposed inventory rows, validates the actual plan, writes shipments and stock deltas, consumes the reservation, confirms the order, and stores the final response together. Decline/no-charge/refund finalization atomically releases stock and stores the response instead.

| Durable state | Next action |
| --- | --- |
| PAYMENT_PENDING | Submit persisted charge ID; uncertainty becomes PAYMENT_UNKNOWN |
| PAYMENT_UNKNOWN | Lookup same ID; approval becomes PAID, definitive no-charge/decline releases, pending/errors/missing records retry |
| PAID | Search outside stock locks, validate the proposal under locks, then confirm the selected plan or original hold; transient errors leave recoverable PAID work |
| REFUND_PENDING | Reuse persisted refund ID until refund confirmed, then release and finalize REFUNDED |
| CONFIRMED / PAYMENT_DECLINED / PAYMENT_FAILED / REFUNDED | Replay only; no further effects |

A fulfilment node with `fulfilment_enabled=false` is the defined permanent post-charge failure for this phase. The worker persists REFUND_PENDING and a stable refund ID before making a refund call. The deterministic compensation fixture disables its own node. Missing stock/line anomalies and database errors remain recoverable work rather than triggering an unsafe refund/release.

Lock order is checkout key, existing order, reservation, then inventory in ascending `(node_id,sku_id)`. Initial checkout locks its new key and reservation and inserts a new order; it never locks an existing order while holding a reservation. Same-key retries read the durable result and release their transaction. Work claiming locks only an order, then commits. Expiry locks reservation then inventory and never requests an order/key lock. These paths have compatible lock orders. Tokens fence old workers even if they finish after a replacement takes ownership.

The HTTP handler polls with short pooled queries and waits without a transaction, lock, or dedicated client. A disconnected caller stops waiting but does not cancel durable checkout. Confirmation or business failure is saved in the same transaction as the terminal order transition. Replays never reapply stock or payment effects, including after release or consumption.

Worker settings are explicit defaults in `src/workers/checkout-worker.js`, `src/models/checkout-model.js`, and `src/services/checkout-service.js`:

| Setting | Value and purpose |
| --- | --- |
| Claim capacity | 2 concurrent slots per replica; one row claimed per free slot |
| Sweep interval | 100ms after current slots finish; no overlapping sweep |
| Lease | 10 seconds, measured with PostgreSQL time; expired work is reclaimable |
| Provider HTTP timeout | 1.5 seconds per request; much shorter than lease |
| Retry backoff | Exponential 200ms to 2s, persisted due_at using database time |
| Database failure | Transaction rolls back; lease expiry makes work eligible again |
| HTTP checkout wait | 25 seconds, polling every 75ms; then retryable 503 |

State advances are due immediately. Ambiguous payment has no retry-count or cart-deadline failure cutoff. A prolonged provider outage can retain CHECKOUT_PENDING stock until a definitive result is available. `order_events`, `orders.last_reason`, lease/token fields, and structured logs record replica, order, transition, and retry reason.

## Durable local payment mock

`harness/payment-provider.js` runs as the separate `payment` Compose service. Its PostgreSQL pool and transactions are independent of application checkout transactions. Charge outcomes, actual charge effects, and refunds live in `mock_provider`; there are no foreign keys into application tables. Normal operation uses the same PostgreSQL database for the two schemas, which also permits a consistent invariant snapshot.

Provider endpoints are `POST /charges/:id`, `GET /charges/:id`, `POST /refunds/:id`, and `GET /refunds/:id`. Charge details contain orderId, reservationId, amount (integer cents encoded as a string), and currency; refund details contain chargeId and amount. IDs are UUIDs. Uniqueness on charge ID and logical order prevents a second charge; refund ID and charge ID uniqueness prevent a second refund. Reusing an ID with different details returns 409. Retries resolve the persisted choice, never reroll it.

For new charge IDs, 15% decline, 5% delay their response beyond the client's timeout, and 80% approve normally. Ambiguity chooses either a durable charge or a durable NO_CHARGE decision. Lookup distinguishes APPROVED, DECLINED, NO_CHARGE, PENDING, and ambiguous MISSING. A missing record is not treated as proof of no charge.

Test controls are SQL fixtures under `harness/test-controls.sql`, not public API endpoints. `MOCK_TEST_CONTROLS=1` requires the guarded test database and PHASE1_TEST=1 before creating/reading them. They force approval, decline, both timeout cases, pending/missing lookups, temporary lookup errors, and a lost first refund response. `CHECKOUT_TEST_HOOKS=1` loads the guarded crash gate. Neither setting is enabled in normal Compose. The lost refund response occurs after the refund transaction commits, so resubmitting its stable ID resolves the same refund.

## Configuration and source map

| Setting | Default/use |
| --- | --- |
| DATABASE_URL | Required connection URL; explicitly supplied by Compose |
| PORT | 3000 inside API containers; 3001/3002 on localhost |
| PAYMENT_URL | http://payment:4000 in Compose; verifier launches a local provider if absent |
| REPLICA_ID | Optional log/claim identity; defaults to a process UUID |
| API_URLS | Test-only comma-separated replica URLs; verifier starts two local processes if absent |
| PHASE1_TEST | Must equal 1 for fixture-based integration tests |
| POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB | Official PostgreSQL image initialization settings in Compose |

Normal local credentials are `aptos_local / aptos_local_password`, database `aptos_local`. Test credentials and database are separate. These are clearly named disposable development settings.

- `src/server.js`: API process entry point, worker startup, and graceful shutdown.
- `src/app.js`: Express setup, shared middleware, and MVC route mounting.
- `src/routes/`: HTTP method/path declarations grouped by feature.
- `src/controllers/`: request handling, response formatting, and delegation to services/models.
- `src/views/`: JSON response formatting, the MVC view layer for this API.
- `src/models/`: PostgreSQL reservation and checkout operations, including lock-sensitive SQL and transactions.
- `src/models/allocation-model.js`: unlocked candidate-capacity snapshot and search invocation.
- `src/services/`: cart normalization/planning, pure bounded allocation, and checkout orchestration.
- `src/workers/`: expiry and checkout background workers.
- `src/integrations/`: payment mock HTTP client.
- `src/config/database.js`: PostgreSQL pool and transaction cleanup.
- `src/errors/`, `src/middleware/`: shared errors, HTTP error handling, and 404 handling.
- `migrations/001_inventory.sql`, `002_checkout.sql`, `003_distances.sql`, `src/migrate.js`: additive schema migrations and runner.
- `harness/greedy-baseline.js`, `harness/compare.js`: deterministic, service-free planner comparison.
- `Dockerfile`, `compose*.yaml`, `package-lock.json`: reproducible container build and runtime.

Images are pinned to official `node:22.22.0-bookworm-slim` and `postgres:18.1-bookworm`. The image build uses `npm ci --omit=dev`; only Express and pg are direct dependencies. Node 22 is an LTS line ([Node release schedule](https://github.com/nodejs/Release)); PostgreSQL 18 is a supported major ([PostgreSQL version policy](https://www.postgresql.org/support/versioning/)).

## Phase 4 measured acceptance run

The latest isolated full run used seed **41329** and passed all **45** Phase 1–3 regression tests, the 5,000-call load, crash recovery, six-minute cleanup, 500 replays, and the final invariant snapshot. It took **365 seconds from the start of reservation traffic**; allow about **7–8 minutes** for the complete command, including container build and regressions. Results are in `verification/acceptance-results.json` and all initial terminal requests/bodies in `verification/operation-ledger.json`. The payment mock draws its 15% decline and 5% ambiguity mix randomly for new IDs, so business-outcome counts and timing vary between runs; the test asserts safety and exact request counts, not a predetermined payment histogram.

| Measured item | Latest full run |
| --- | ---: |
| Initial sellable stock | 1,200 across 50 SKUs and 200 node/SKU rows |
| Reservation requests | 5,000: 426 held, 4,574 `OUT_OF_STOCK`; 8 additional retry calls after `RESERVATION_BUSY` |
| Abandoned successful holds | 42 |
| Initial checkout HTTP calls | 5,000: 384 valid-hold originals, 4,616 same-key duplicates, 0 fabricated/expired IDs |
| Peak admitted checkout concurrency | 64 (configured limit 64); reservations peaked at 40 |
| Initial checkout calls sent before kill | 33 to survivor, 32 to killed replica; overall initial calls were 4,968 to survivor and 32 to killed replica |
| Checkout response classes | 3,998 confirmed, 832 declined, 170 definitive no-charge failures |
| Additional checkout retries | 31 after 31 transport failures caused by the kill; no unresolved calls |
| Checkout latency | p50 18 ms, p95 10,112 ms, p99 13,329 ms; 68,003 ms checkout wave |
| Crash proof | SIGKILL at persisted post-charge gate; one order, one charge effect, two submissions of the same charge ID, two shipped units |
| Six-minute deadline | At 360.024 seconds after kill: 0 reserved units, 0 open orders; survivor ran alone |
| Replay sample | 500 distinct completed keys: 106 checkout successes, 77 checkout failures, 108 reservation successes, 209 stock shortages |
| Replay result | 0 status/body mismatches, 0 new durable effects, 0 unresolved requests |

The workload's actual admission peak was **64**, so this is 5,000 total checkout calls under a 64-request client limit, not 5,000 simultaneous sockets. The 31 recovery calls are additional to the 5,000 initial calls. The report timestamps hold creation ending at **10:02:17.152 UTC**, the SIGKILL at **10:02:17.515 UTC**, and the cleanup check at **10:08:17.539 UTC**. No new hold was introduced during the six-minute clock. The invariant checker validates final stock and payment state at one repeatable-read snapshot, while the targeted last-unit and two-paid-order regression tests verify the stock available at the transaction boundary. No throughput gain is claimed from this measurement.

The standalone benchmark evaluated eight feasible carts and excluded one infeasible cart from both denominators. Greedy split **7/8 = 87.5%**, with 15 total shipments and 101 km. The optimizer split **1/8 = 12.5%**, with 9 shipments and 270 km. The 10,000-state search bound cut off zero fixtures. Fewer shipments outrank shorter distance by design. Run `node harness/compare.js` inside the pinned Node image as shown above to reproduce this deterministic output.

Known limits: `DEFAULT` is a seeded destination rather than a customer address; 100 km is the documented migration distance for existing nodes. A long provider outage can retain checkout-owned stock until its outcome becomes definitive. The provider shares a database server with the application but commits independently; real payments would need authenticated external reconciliation. The subset search can return a feasible plan without proof at its state bound. With another week, I would add operational alerts for long `PAYMENT_UNKNOWN` leases, destination ingestion, a larger optimization fixture pack, and independent load hosts. The 5,000-call composition is deliberate under the 1,200-unit stock cap.

The two-page [design document](docs/Aptos_P1_Design.pdf) and its [editable source](docs/design.md) describe the boundaries and trade-offs. Page 2 flags decisions for Aman to review before submitting; the document does not claim his approval.

Earlier verification notes are preserved in [Phase 1–3 history](docs/phase1-3-verification-history.md).
