# Aptos P1 — Phases 1 and 2

Two Express API replicas share PostgreSQL inventory, reservations, durable checkout orders, and idempotency records. Both run expiry and checkout recovery workers. A separate local payment mock persists its own outcomes in the `mock_provider` schema through independent commits. Phase 2 confirms the held nodes as shipments; shipment search remains Phase 3 and the 5,000-cart workload remains Phase 4. `consistency.md` is preserved unchanged.

## Run with containers

Prerequisite: a Docker Compose v2-compatible runtime running Linux containers. No host Node.js, PostgreSQL, cloud account, or API keys are required. The first build needs internet access to pull images and npm packages.

```sh
docker compose up --build
```

PostgreSQL becomes healthy, the dedicated migration service applies pending migrations, and the payment service initializes its independent schema. Both APIs start from the same image after migrations succeed and payment is healthy. The migration service exiting successfully is expected. Migrations are tracked in `schema_migrations` and serialized by a transaction-scoped advisory lock. Migration 002 upgrades existing Phase 1 data without resetting it. Neither PostgreSQL nor payment publishes a host port.

In another terminal:

```sh
docker compose run --rm seed
curl http://localhost:3001/ready
curl http://localhost:3002/ready
```

Both readiness requests return `200 {"ready":true}` after a database query. An unavailable database returns `503 {"ready":false}`. PostgreSQL has no published host port. API ports are bound to localhost.

The seed creates NODE-A and NODE-B, with SKU-A and SKU-B. NODE-A has three SKU-A units, two protected by safety stock; NODE-B has ten, one protected. Seeding again preserves existing inventory and reservations.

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

To stop while retaining data:

```sh
docker compose down
```

To **delete this project's disposable demo data** and start over:

```sh
docker compose down --volumes
docker compose up --build
docker compose run --rm seed
```

## Run all Phase 1 and Phase 2 checks

The standalone test Compose file uses a separate project, database, credentials, and temporary database storage; it publishes no ports and does not mount the demo data volume.

```sh
docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests
docker compose -p aptos-p1-tests -f compose.test.yaml down --volumes
```

The first command returns the suite's exit status. It starts the migrated database, durable payment mock, and both replicas, then runs the built-in Node test runner and invariant checker, including the real process-kill recovery test. Run the cleanup command after collecting the result. Do not combine the normal and test Compose files with multiple `-f` arguments.

The suite uses unique fixture namespaces and never truncates tables or resets reviewer rows. Fixture mutations require both `PHASE1_TEST=1` (the existing guard name is retained) and a database named `aptos_phase1_test` or `aptos_phase1_test_<alphanumeric suffix>`. Tests are sequential, have a finite 120-second file timeout, bounded HTTP requests, and bounded polling. They can be rerun against the same test database. The crash test creates and removes only its own randomly named test database; the test database role needs CREATEDB (provided by the test Compose configuration).

Coverage includes readiness; validation; duplicate normalization; multi-SKU and split-node holds; safety stock; atomic shortage; the cross-replica last-unit race; sequential and deliberately overlapping replay; rollback handoff; stale-plan fallback; locked shortage revalidation; exhausted retries; durable failure replay; database constraints; five-minute database deadlines; automatic and repeated expiry; killed-creator recovery and restart replay; failure rollback after a stock write; worker failure/retry/drain behavior; and the checker's diagnostic nonzero exit. Tests move only their own fixture deadlines into the past; the production five-minute TTL is unchanged.

Phase 2 additionally tests approval, decline, both timeout outcomes, lookup failures and ambiguous missing records, checkout ownership past cart expiry, overlapping keys and dropped HTTP callers, competing checkout keys, stale claim fencing, multi-node confirmation rollback, provider ID conflicts, and compensation with a lost refund response.

`test/recovery.test.js` starts exactly two APIs and a separate provider against an owned test database. A test-only gate writes a durable marker after charge commit but before the worker applies the result. The test checks that marker, the charge ledger, and the still-PAYMENT_PENDING order, then sends SIGKILL to the recorded owner. PostgreSQL, payment, and the other API stay running. The survivor waits for the real lease to expire, safely resubmits the same charge ID, and confirms once. The test prints `CRASH PROOF` from persisted records: owner/token, final stock, provider submission/effect counts, and the survivor's order events. It is synchronized on database evidence, not a timed sleep. No Docker socket is exposed to the test container. The original Phase 1 killed-creator expiry test is also retained.

With local Node/PostgreSQL and the test environment below, `npm run verify:phase1` selects the 20 Phase 1 checks; `npm run verify:phase2` selects the 13 checkout/recovery checks. `npm test` and `npm run verify` run both groups. The verifier starts a provider and two API processes if external URLs are not supplied.

Check the running demo database without modifying it:

```sh
docker compose run --rm check
```

The checker uses one repeatable-read snapshot across the application and provider schemas in the same database. It verifies conservation, safety stock, reserved quantities against HELD/CHECKOUT_PENDING lines, sold quantities against confirmed shipments, shipment/held-line equality, one order per reservation, checkout outcome/state consistency, and charge/refund effects. It prints affected node/SKU identifiers for stock violations and exits 1 on violations or database errors. The Phase 1 stale-plan fixture now simulates capacity removal by reducing initial/available together rather than inventing a sale with no order, so it remains valid under the stronger allocation invariant.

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

Planning uses stable node ID order and sellable capacity (`available - safety_stock`) outside the transaction. It can split a SKU across nodes. The transaction claims the key, locks planned stock in ascending `(node_id, sku_id)` order using matching JavaScript/SQL C ordering, and revalidates capacity. Stale plans roll back and replan up to five times. Before saving a shortage, it locks all existing candidates for the requested SKUs in the same order and verifies their total capacity. If capacity appeared, it retries. This prevents a stale selected node or negative snapshot from causing a false shortage. Inventory topology is provisioned through fixtures; there is no concurrent stock-row creation API in Phase 1. Shipment/node-count optimization is deferred.

The database enforces `sold + reserved + available = initial`, nonnegative counters, and `available >= safety_stock`. A hold moves available to reserved. Reservation expiry is set from PostgreSQL `clock_timestamp()` after stock locks are obtained. Each worker processes at most 50 expired holds per sweep, waits one second between completed sweeps, and never overlaps its own sweeps. It claims one expired HELD reservation with `FOR UPDATE SKIP LOCKED`, locks its stock in canonical order, releases stock, and marks EXPIRED in one transaction. Each hold has its own transaction. Failures are logged and retried on the next sweep.

Checkout preserves the same reservation-before-inventory lock order, checks database time after locking, and takes ownership through CHECKOUT_PENDING. The expiry worker continues to release only HELD rows. No payment calls occur inside stock transactions.

On SIGTERM/SIGINT, the server stops accepting connections and scheduling both workers, drains HTTP and worker transactions, and then closes the pool once. Unexpected errors are logged server-side; database details are omitted from HTTP errors.

## Durable checkout and recovery

`POST /checkout` accepts only a UUID `reservationId`, normalized to lowercase before fingerprinting. Keys are scoped by operation (`checkout` versus `reservations`), with no caller identity in this assessment. A reservation can have only one order even under different keys. A same-key replay is resolved before checking the reservation's current state.

| HTTP | Checkout outcome | Meaning |
| --- | --- | --- |
| 201 | CONFIRMED | Body contains orderId and held-node shipment lines |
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

1. `src/checkout.js:claimCheckout` claims the unique key, locks the reservation, checks current database time, inserts PAYMENT_PENDING with a stable charge ID, and changes the hold to CHECKOUT_PENDING in one transaction. The mock price is 100 USD cents per unit, persisted on the order. No catalog/payment integration is required.
2. `src/saga.js:claimWork` commits a lease/token claim before `src/checkout-worker.js` calls `src/payment-client.js`. Provider calls run with no transaction or checked-out client. `src/saga.js:applyResult` checks the token, expected state, and unexpired lease under the order lock before changing state.
3. In PAID, `applyResult` locks the reservation and canonical inventory rows, writes shipments, moves reserved to sold, consumes the reservation, confirms the order, and stores the final response together. Decline/no-charge/refund finalization atomically releases stock and stores the response instead.

| Durable state | Next action |
| --- | --- |
| PAYMENT_PENDING | Submit persisted charge ID; uncertainty becomes PAYMENT_UNKNOWN |
| PAYMENT_UNKNOWN | Lookup same ID; approval becomes PAID, definitive no-charge/decline releases, pending/errors/missing records retry |
| PAID | Confirm the original held nodes; transient errors leave recoverable PAID work |
| REFUND_PENDING | Reuse persisted refund ID until refund confirmed, then release and finalize REFUNDED |
| CONFIRMED / PAYMENT_DECLINED / PAYMENT_FAILED / REFUNDED | Replay only; no further effects |

A fulfilment node with `fulfilment_enabled=false` is the defined permanent post-charge failure for this phase. The worker persists REFUND_PENDING and a stable refund ID before making a refund call. The deterministic compensation fixture disables its own node. Missing stock/line anomalies and database errors remain recoverable work rather than triggering an unsafe refund/release.

Lock order is checkout key, existing order, reservation, then inventory in ascending `(node_id,sku_id)`. Initial checkout locks its new key and reservation and inserts a new order; it never locks an existing order while holding a reservation. Same-key retries read the durable result and release their transaction. Work claiming locks only an order, then commits. Expiry locks reservation then inventory and never requests an order/key lock. These paths have compatible lock orders. Tokens fence old workers even if they finish after a replacement takes ownership.

The HTTP handler polls with short pooled queries and waits without a transaction, lock, or dedicated client. A disconnected caller stops waiting but does not cancel durable checkout. Confirmation or business failure is saved in the same transaction as the terminal order transition. Replays never reapply stock or payment effects, including after release or consumption.

Worker settings are explicit defaults in `src/checkout-worker.js`, `src/saga.js`, and `src/checkout.js`:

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

- `src/app.js`: HTTP route, validation/error boundary, readiness.
- `src/cart.js`: normalization, fingerprint, provisional planning.
- `src/reservations.js`: idempotency and reservation transaction.
- `src/checkout.js`: checkout key claim and HTTP waiting.
- `src/saga.js`: work claims and terminal stock transactions.
- `src/checkout-worker.js`, `src/payment-client.js`: worker lifecycle and provider I/O.
- `harness/payment-provider.js`, `harness/provider-schema.sql`: independently committed mock payments.
- `src/db.js`: pool and transaction cleanup.
- `src/expiry.js`, `src/server.js`: worker and process lifecycle.
- `migrations/001_inventory.sql`, `migrations/002_checkout.sql`, `src/migrate.js`: additive schema migrations and runner.
- `harness/`: seed, fixtures, invariant checker, replica processes, grouped verifier.
- `test/`: unit, worker lifecycle, real PostgreSQL/HTTP tests.
- `Dockerfile`, `compose*.yaml`, `package-lock.json`: reproducible container build and runtime.

Images are pinned to official `node:22.22.0-bookworm-slim` and `postgres:18.1-bookworm`. The image build uses `npm ci --omit=dev`; only Express and pg are direct dependencies. Node 22 is an LTS line ([Node release schedule](https://github.com/nodejs/Release)); PostgreSQL 18 is a supported major ([PostgreSQL version policy](https://www.postgresql.org/support/versioning/)).

## Verification performed in this workspace

The available environment was Windows with Node 22.18.0, PostgreSQL 18.0, Docker Desktop Engine 29.9.3, and Compose 5.7.1. The `docker` executable was installed under the user's Docker Desktop directory, which the original tool session had not inherited in PATH. Adding that directory for each command allowed Docker verification. The existing npm lockfile and dependencies were retained.

- Before Phase 2 edits: `npm run verify` on the existing Phase 1 test database passed **20/20** with all original invariants holding.
- `npm ci --ignore-scripts --offline=true`: installed the retained lockfile successfully; audit reported zero vulnerabilities. All JavaScript files passed `node --check`. Demo `npm run seed` and standalone `npm run check` also passed against the upgraded schema.
- Feature runs: checkout approval/decline plus regressions passed 22 tests; expanded checkout plus regressions passed 31 tests. `npm run verify:phase2` passed **13/13**, including a separately owned two-replica crash database.
- Final combined run before the container check: `npm run verify` against a newly created `aptos_phase1_test_p2clean` database applied migrations 001 and 002 and passed **33/33**, with zero failures and all Phase 1/2 invariants holding. It used two independent API processes, a separate durable provider process, and real PostgreSQL.
- Docker integration run: `docker compose -p aptos-phase2-tests -f compose.test.yaml run --build --rm tests` built the official Node 22.22 and PostgreSQL 18.1 images, started the isolated database, migration job, payment service, and two healthy APIs, then passed **33/33** tests inside the test container. The synchronized crash test proved two submissions of one charge ID, one charge effect, one confirmed order, one sold unit, and zero reserved units. `docker compose -p aptos-phase2-tests -f compose.test.yaml down --volumes` removed the isolated test stack and its temporary data.
- Clean demo startup: `docker compose -p aptos-phase2-demo -f compose.yaml up --build -d` built and started PostgreSQL, migrations, the payment mock, and both APIs. `docker compose -p aptos-phase2-demo -f compose.yaml run --rm seed` succeeded. `Invoke-RestMethod http://localhost:3001/ready` and the corresponding port 3002 call both returned `{ready: true}`. Both API containers and the payment/database containers showed healthy status. This disposable demo stack remains running under project `aptos-phase2-demo`.
- The recovery test also passed in the container suite. It sent Node's `SIGKILL` to the recorded API worker in its isolated environment, after a persisted database gate proved the provider had committed.
- The final crash proof recorded owner `crash-right`, survivor `crash-left`, two submissions of the same charge ID, **one charge effect, one confirmed order, one sold unit, and zero reserved units**. The event records showed the survivor advancing PAYMENT_PENDING to PAID to CONFIRMED after the owner's persisted crash-window marker.
- Both Compose YAML files parsed with PyYAML; shared-image, provider health gate, test-isolation, and production test-control exclusion checks passed.

The local verification used an isolated cluster under ignored `.local-pg/`, listening only on 127.0.0.1:55432. To reproduce with an existing disposable local PostgreSQL server (optional developer path):

```powershell
npm ci
$env:DATABASE_URL='postgres://aptos_test@127.0.0.1:55432/aptos_phase1_test_p2clean'
$env:PHASE1_TEST='1'
npm run verify
```

The first Docker command without a PATH adjustment failed because this terminal session did not resolve `docker`. The actual Docker checks used:

```powershell
$env:Path += ';C:\Users\Raghu\AppData\Local\Programs\DockerDesktop\resources\bin'
docker compose -p aptos-phase2-demo -f compose.yaml up --build -d
docker compose -p aptos-phase2-tests -f compose.test.yaml run --build --rm tests
```

Docker startup, migration gating, payment health gating, both mapped readiness endpoints, and the full containerized regression suite were runtime-verified. The process-level recovery test sent SIGKILL to a Linux-container-style process running on Windows; host-process SIGKILL recovery was separately verified. The provided directory has no Git metadata, so no Git diff or commit was available.
