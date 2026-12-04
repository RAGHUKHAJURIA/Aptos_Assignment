# Aptos P1 project and API guide

[Quick start, tests, and measured results](../README.md) · [Shared Postman collection](<https://raghukhajuria-2a1d3542-7774639.postman.co/workspace/Raghu-'s-Workspace~ce541091-950a-4107-8e43-4789b1f6427a/collection/47748803-0f7cc45d-cbc5-4e5b-bc4b-eba4e4f6031f?action=share&creator=47748803>) · [Local importable collection](../postman/Aptos-P1.postman_collection.json)

Run all commands from the repository root. Start the ordinary stack with `docker compose up --build`. The UI is at <http://localhost:3100>. The two separate API replicas in this working copy are at <http://localhost:3401/ready> and <http://localhost:3402/ready>. Run `docker compose port api1 3000` and `docker compose port api2 3000` if you changed local port settings. PostgreSQL and the payment provider are internal to Compose.

## Project structure

```text
Aptos_Assignment/
├── .dockerignore                 Docker build exclusions
├── .gitignore                    generated/local file exclusions
├── README.md                    quick start, test commands, measured results
├── consistency.md               stock, payment, and recovery contract
├── report.md                    project report
├── compose.yaml                 normal two-replica stack and reviewer UI
├── compose.test.yaml            isolated PostgreSQL, regressions, and acceptance
├── compose.ui-test.yaml         isolated deterministic reviewer scenarios
├── compose.ui-smoke.yaml        UI smoke-test configuration
├── Dockerfile                   API, workers, migration, and harness image
├── package.json                 backend scripts and dependencies
├── package-lock.json            pinned backend dependency tree
├── migrations/
│   ├── 001_inventory.sql        nodes, SKUs, stock, holds, idempotency
│   ├── 002_checkout.sql         orders, shipments, payment work
│   └── 003_distances.sql        destination-to-node distances
├── src/
│   ├── app.js                   Express assembly
│   ├── server.js                API and worker entry point
│   ├── migrate.js               schema migration runner
│   ├── config/database.js       PostgreSQL pool and transaction helper
│   ├── routes/                 health, reservation, checkout, review, demo routes
│   ├── controllers/            request handlers for those routes
│   ├── models/                 SQL for stock, reservations, checkout, allocation
│   ├── services/               cart validation, checkout, pure allocation search
│   ├── integrations/           payment provider client
│   ├── workers/                checkout saga and reservation expiry
│   ├── errors/                 business and HTTP errors
│   ├── middleware/             error handlers
│   └── views/                  JSON response helper
├── harness/
│   ├── seed.js                  repeat-safe normal demo stock
│   ├── seed-review.js           isolated scenario stock
│   ├── payment-provider.js      durable local mock provider
│   ├── fixtures.js              reusable database fixtures
│   ├── full-acceptance.js       5,000-call load, crash, replay, cleanup
│   ├── invariants.js            stock, order, payment consistency checks
│   ├── check.js                 live invariant-check command
│   ├── compare.js               optimizer versus greedy fixture pack
│   ├── greedy-baseline.js       nearest-node baseline
│   ├── verify.js                regression runner
│   ├── processes.js             test process helpers
│   ├── worker-gate.js           deterministic crash synchronization
│   ├── provider-schema.sql      independent provider records
│   └── test-controls.sql        isolated provider fault controls
├── test/                      Node tests: inventory, checkout, recovery,
│                              allocation, worker, readiness, review
├── ui/
│   ├── .dockerignore             UI build exclusions
│   ├── Dockerfile               production React build/runtime
│   ├── Dockerfile.e2e           browser test image
│   ├── package.json             React/Vite dependencies
│   ├── package-lock.json        pinned UI dependency tree
│   ├── server.mjs               fixed same-origin proxy to two replicas
│   ├── vite.config.js           frontend build configuration
│   ├── playwright.config.js     browser test settings
│   ├── e2e/                     browser walkthrough and clean-stack tests
│   └── src/                     React pages, API client, CSS, UI tests
├── postman/
│   └── Aptos-P1.postman_collection.json
├── docs/
│   ├── PROJECT_GUIDE.md         this guide
│   ├── design.md                system design
│   ├── Aptos_P1_Design.pdf      rendered design document
│   ├── acceptance-checklist.md  requirement-to-check map
│   ├── phase1-3-verification-history.md
│   └── render_design.py         PDF renderer
└── tools/package_submission.py  optional private submission packager
```

The source directories contain these files:

```text
src/
├── app.js
├── server.js
├── migrate.js
├── config/database.js
├── controllers/
│   ├── checkout-controller.js
│   ├── demo-scenario-controller.js
│   ├── health-controller.js
│   ├── reservation-controller.js
│   └── review-controller.js
├── errors/checkout-errors.js, http-error.js
├── integrations/payment-client.js
├── middleware/error-handlers.js
├── models/
│   ├── allocation-model.js
│   ├── checkout-model.js
│   ├── reservation-model.js
│   └── review-model.js
├── routes/
│   ├── checkout-routes.js
│   ├── demo-scenario-routes.js
│   ├── health-routes.js
│   ├── reservation-routes.js
│   └── review-routes.js
├── services/allocation-service.js, cart-service.js, checkout-service.js
├── views/json-view.js
└── workers/checkout-worker.js, expiry-worker.js

test/
├── allocation.integration.test.js
├── allocation.unit.test.js
├── checkout.test.js
├── comparison.test.js
├── integration.test.js
├── readiness.test.js
├── recovery.test.js
├── review.test.js
├── unit.test.js
└── worker.test.js

ui/
├── index.html
├── e2e/clean-stack.spec.js, reviewer.spec.js
└── src/
    ├── api.js, api.test.js
    ├── App.jsx, main.jsx
    ├── reviewer-extra.css, styles.css
    └── data/acceptance.json
```

`verification/` contains generated test reports when a harness runs; it is not normal application data. `.env`, build output, dependencies, and database volumes are local/generated.

## Public routes and sample requests

Use **either** API replica for every route below. In Postman set `A` to the port from `docker compose port api1 3000` and `B` to the port from `docker compose port api2 3000`. Set **Body → raw → JSON** for POSTs and add `Content-Type: application/json` plus `Idempotency-Key: <unique-key>` in **Headers**. No bearer token is needed. The [local collection](../postman/Aptos-P1.postman_collection.json) contains ready-to-send requests and saves returned IDs as collection variables; Postman's “No environment” setting is fine.

| Route | Purpose | Postman URL and sample input | Expected result |
| --- | --- | --- | --- |
| `GET /` | Identify the replica | `http://localhost:3401/` | `200` with replica identity. |
| `GET /ready` | Check database, migrations, provider | `http://localhost:3401/ready` and `http://localhost:3402/ready` | `200` with `ready: true` when usable. |
| `GET /inventory` | Inspect live stock | `http://localhost:3401/inventory?skuId=SKU-B&limit=10&offset=0` | `200`; counters include initial, available, safety stock, reserved, sold, sellable. `q`, `nodeId`, `skuId`, `limit` (1–200), `offset` are optional. |
| `GET /activity` | See recent reservations and linked orders | `http://localhost:3401/activity?limit=8` | `200` with recent reservation IDs, persisted states, and linked order IDs/states. `limit` is 1–25. |
| `POST /reservations` | Hold a cart for five minutes | `http://localhost:3401/reservations`; header `Idempotency-Key: cart-001`; body `{"lines":[{"skuId":"SKU-B","quantity":1}]}` | `201` with a real `reservationId`, `expiresAt`, and held node/SKU lines; `409 OUT_OF_STOCK` if the whole cart cannot be held. |
| `GET /reservations/:id` | See persisted hold and linked order | `http://localhost:3402/reservations/PASTE_REAL_RESERVATION_UUID` | `200` with state, lines, expiry, and linked order if checkout started. |
| `POST /checkout` | Pay and confirm a held reservation | `http://localhost:3402/checkout`; header `Idempotency-Key: checkout-001`; body `{"reservationId":"PASTE_REAL_RESERVATION_UUID"}` | `201` with order ID and shipments on success; a documented business `409` on decline/failure, or retryable `503 CHECKOUT_PENDING`. |
| `GET /orders/:id` | See persisted payment/order state and shipments | `http://localhost:3401/orders/PASTE_REAL_ORDER_UUID` | `200` with order state and shipments. Read `GET /reservations/:id` to find the order ID after a failure. |
| `GET /health` on UI port | Check the separate React server | `http://localhost:3100/health` | `200` when the UI service is healthy. |

**Use the actual UUID from your reservation response.** A missing, placeholder, or malformed `reservationId` gives `400 INVALID_REQUEST`. A valid but expired hold cannot be checked out. For a new checkout, use a **new key**. Reusing one checkout key with a *different* reservation gives `409 IDEMPOTENCY_CONFLICT`. To replay, send the **same key and exact body** to the other replica; the status and body are preserved. If checkout is pending or its connection drops, retry with the same key. Unknown record IDs return `404`.

### Postman sequence

1. Import [the local collection](../postman/Aptos-P1.postman_collection.json) or open the [shared collection](<https://raghukhajuria-2a1d3542-7774639.postman.co/workspace/Raghu-'s-Workspace~ce541091-950a-4107-8e43-4789b1f6427a/collection/47748803-0f7cc45d-cbc5-4e5b-bc4b-eba4e4f6031f?action=share&creator=47748803>). Set its `apiA`/`apiB` collection variables to your active ports.
2. Send **Create reservation** on A with `{"lines":[{"skuId":"SKU-B","quantity":1}]}`. Copy its `reservationId`. Send **Read reservation** on B to see `HELD`.
3. Send **Checkout** on B with `{"reservationId":"<that UUID>"}` and a *fresh* checkout key before the five-minute expiry. A confirmed checkout returns `201`; payment is probabilistic in the normal stack, so a decline or timeout is also a real outcome.
4. Send **Read reservation** and **Read order** with the returned ID (or `reservation.order.id`). Replay each POST with its original key/body on the other replica. Change the key for a new operation.

The UI refreshes visible inventory and recent activity about every **5 seconds**. A hold or checkout sent through Postman/curl appears on Overview and Inventory without reloading. Copy its ID from `GET /activity` or the POST response, open **Reserve & Checkout → Follow an existing reservation**, and paste it to follow persisted expiry, order state, and shipments. Refresh pauses while the browser tab is hidden; the backend remains authoritative.

### Linux/macOS: every normal route with curl

```bash
A="http://$(docker compose port api1 3000)"
B="http://$(docker compose port api2 3000)"
curl -i "$A/"
curl -i "$A/ready"; curl -i "$B/ready"
curl -i "$A/inventory?skuId=SKU-B&limit=10&offset=0"
curl -i "$A/activity?limit=8"
curl -i http://localhost:3100/health

reserve_key="reserve-$(date +%s)-$$"
cart='{"lines":[{"skuId":"SKU-B","quantity":1}]}'
curl -i "$A/reservations" -H 'Content-Type: application/json' -H "Idempotency-Key: $reserve_key" -d "$cart"
curl -i "$B/reservations" -H 'Content-Type: application/json' -H "Idempotency-Key: $reserve_key" -d "$cart"  # replay
read -r -p 'Paste reservationId from the 201 response: ' RID
curl -i "$B/reservations/$RID"

checkout_key="checkout-$(date +%s)-$$"
checkout_body="{\"reservationId\":\"$RID\"}"
curl -i "$B/checkout" -H 'Content-Type: application/json' -H "Idempotency-Key: $checkout_key" -d "$checkout_body"
curl -i "$A/checkout" -H 'Content-Type: application/json' -H "Idempotency-Key: $checkout_key" -d "$checkout_body"  # replay
curl -i "$A/reservations/$RID"  # order.id is here even after a payment failure
read -r -p 'Paste orderId from checkout or reservation read: ' OID
curl -i "$B/orders/$OID"
```

### Windows: every normal route with PowerShell

```powershell
$A = 'http://' + (docker compose port api1 3000).Trim()
$B = 'http://' + (docker compose port api2 3000).Trim()
Invoke-RestMethod "$A/"
Invoke-RestMethod "$A/ready"; Invoke-RestMethod "$B/ready"
Invoke-RestMethod "$A/inventory?skuId=SKU-B&limit=10&offset=0"
Invoke-RestMethod "$A/activity?limit=8"
Invoke-RestMethod 'http://localhost:3100/health'

$reserve = @{ Method='Post'; ContentType='application/json'
  Headers=@{'Idempotency-Key'=('reserve-' + [guid]::NewGuid())}
  Body='{"lines":[{"skuId":"SKU-B","quantity":1}]}' }
$hold = Invoke-RestMethod "$A/reservations" @reserve
$hold
Invoke-RestMethod "$B/reservations" @reserve  # identical replay
Invoke-RestMethod "$B/reservations/$($hold.reservationId)"

$checkout = @{ Method='Post'; ContentType='application/json'
  Headers=@{'Idempotency-Key'=('checkout-' + [guid]::NewGuid())}
  Body=(@{reservationId=$hold.reservationId} | ConvertTo-Json -Compress) }
try { Invoke-RestMethod "$B/checkout" @checkout } catch { $_.ErrorDetails.Message }
try { Invoke-RestMethod "$A/checkout" @checkout } catch { $_.ErrorDetails.Message }  # identical replay
$reservation = Invoke-RestMethod "$A/reservations/$($hold.reservationId)"
if ($reservation.order) { Invoke-RestMethod "$B/orders/$($reservation.order.id)" }
```

PowerShell throws on a business `409`; the `catch` prints the JSON error. A random payment decline is expected sometimes. A `503 CHECKOUT_PENDING` or lost connection means retry the same checkout request and key.

## Isolated deterministic scenario routes

These routes **do not exist in the normal stack**. Start a separate test project and seed it:

```powershell
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml up --build -d reviewer
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml run --rm review-seed
```

Open <http://localhost:3110> for the Scenario Lab. The fixed UI proxy exposes these test-only routes:

| Route | Postman or curl input | Result |
| --- | --- | --- |
| `GET /api/a/__demo/scenario` | `http://localhost:3110/api/a/__demo/scenario` | Lists `approve`, `decline`, `timeout_charge`, `timeout_no_charge`. |
| `POST /api/b/__demo/scenario` | JSON `{"reservationId":"<active REVIEW-COMP hold UUID>","mode":"decline"}` | `200` fixture configured. Optional `pending` and `disableHeldNodes` are booleans. |
| `POST /api/a/reservations` | Normal reservation headers; JSON `{"lines":[{"skuId":"REVIEW-COMP","quantity":1}]}` | `201`, save the ID for the scenario POST. |
| `POST /api/a/checkout` | Normal checkout headers; JSON `{"reservationId":"<same UUID>"}` | For `decline`, `409 PAYMENT_DECLINED`; read order and stock to see restoration. |

```bash
curl -i http://localhost:3110/api/a/__demo/scenario
curl -i http://localhost:3110/api/a/reservations -H 'Content-Type: application/json' -H "Idempotency-Key: demo-$(date +%s)-$$" -d '{"lines":[{"skuId":"REVIEW-COMP","quantity":1}]}'
RID='PASTE_REAL_TEST_UUID'
curl -i http://localhost:3110/api/b/__demo/scenario -H 'Content-Type: application/json' -d "{\"reservationId\":\"$RID\",\"mode\":\"decline\"}"
curl -i http://localhost:3110/api/a/checkout -H 'Content-Type: application/json' -H "Idempotency-Key: demo-checkout-$(date +%s)-$$" -d "{\"reservationId\":\"$RID\"}"
```

```powershell
Invoke-RestMethod 'http://localhost:3110/api/a/__demo/scenario'
$demo = Invoke-RestMethod 'http://localhost:3110/api/a/reservations' -Method Post -ContentType 'application/json' -Headers @{'Idempotency-Key'=('demo-' + [guid]::NewGuid())} -Body '{"lines":[{"skuId":"REVIEW-COMP","quantity":1}]}'
$body = @{reservationId=$demo.reservationId;mode='decline'} | ConvertTo-Json -Compress
Invoke-RestMethod 'http://localhost:3110/api/b/__demo/scenario' -Method Post -ContentType 'application/json' -Body $body
$checkoutBody = @{reservationId=$demo.reservationId} | ConvertTo-Json -Compress
try { Invoke-RestMethod 'http://localhost:3110/api/a/checkout' -Method Post -ContentType 'application/json' -Headers @{'Idempotency-Key'=('demo-checkout-' + [guid]::NewGuid())} -Body $checkoutBody } catch { $_.ErrorDetails.Message }
```

The fixture-control POST is available only in this isolated test profile; public writes still require an idempotency key. The payment service has internal `GET /ready`, `POST /charges/:id`, `GET /charges/:id`, `POST /refunds/:id`, and `GET /refunds/:id` routes on the Compose network. They are called by the checkout worker and exercised by the isolated harness; they have no published host port or ordinary Postman URL. Stop only this disposable project with `docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml down --volumes`.

## See live database counters and use your own SKU

The inventory API and UI show stock without SQL. To inspect exact rows in the ordinary database:

```powershell
docker compose exec -T db psql -U aptos_local -d aptos_local -c "SELECT node_id,sku_id,initial,available,reserved,sold,safety_stock,available-safety_stock AS sellable FROM inventory ORDER BY node_id,sku_id;"
docker compose run --rm check
```

The second command exits nonzero on an invariant violation. It checks `sold + reserved + available = initial`, safety stock, active holds, shipment totals, and order/provider effects. The normal demo has two SKUs; the 50-SKU load fixture lives in a disposable acceptance database.

For an independent example, insert new IDs without refilling existing stock. The same SQL works in PowerShell and Bash via a pipe or a `psql` prompt:

```sql
INSERT INTO fulfilment_nodes(id) VALUES ('MY-NODE') ON CONFLICT DO NOTHING;
INSERT INTO skus(id) VALUES ('MY-SKU') ON CONFLICT DO NOTHING;
INSERT INTO node_distances(destination_id,node_id,distance_km) VALUES ('DEFAULT','MY-NODE',12) ON CONFLICT DO NOTHING;
INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock)
VALUES ('MY-NODE','MY-SKU',10,10,2) ON CONFLICT DO NOTHING;
```

Connect with `docker compose exec db psql -U aptos_local -d aptos_local`, paste the SQL, and use a fresh key to reserve `{"lines":[{"skuId":"MY-SKU","quantity":2}]}`. A request for 9 units from that new row returns `409 OUT_OF_STOCK` because 2 units are protected. Run `docker compose run --rm check` again. The repeat-safe inserts do **not** reset current stock.

## Tests and acceptance evidence

Run the commands in [README: Tests](../README.md#tests). The saved `verification/acceptance-results.json` records the seed, exact workload mix, measured peak concurrency, outcome counts, crash and replay checks, six-minute cleanup, and allocation benchmark. `harness/full-acceptance.js` generates it in an isolated Compose project. The browser tests use the isolated scenario profile. The [acceptance checklist](acceptance-checklist.md) maps requirements to checks, and [design.md](design.md) describes transaction and recovery boundaries.
