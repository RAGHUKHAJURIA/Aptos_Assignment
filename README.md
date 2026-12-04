# Aptos P1: run and test

Two separate Express API replicas share PostgreSQL. The React reviewer console has its own port. Docker Compose also starts migrations, repeat-safe demo data, a durable mock payment provider, and background workers. **Only Docker Desktop with Compose is needed**; no host Node.js, PostgreSQL, account, or API key.

## Start from the repository root

```powershell
docker compose up --build
```

Wait for healthy services. Open:

| Address | Purpose |
| --- | --- |
| <http://localhost:3100> | React reviewer console |
| <http://localhost:3001> | Replica A, JSON API |
| <http://localhost:3002> | Replica B, JSON API |

The API root (`/`) identifies the replica; it does not display the UI. Check both with `curl.exe http://localhost:3001/ready` and `curl.exe http://localhost:3002/ready`; each should return `{"ready":true}`. Visit `/inventory` on either API port for seeded stock. An ignored local `.env` may override `API1_PORT`, `API2_PORT`, or `REVIEWER_PORT`; check it if ports differ. PostgreSQL and the payment mock have no published host ports.

`docker compose down` stops the stack and **keeps stock and orders**. `docker compose down --volumes` deletes this Compose project's data; use it only for disposable data. Startup seeds missing demo rows but never resets existing counters. To add missing demo rows again: `docker compose run --rm seed`.

## Try the real APIs (PowerShell or Postman)

The demo has `SKU-A` and `SKU-B` at `NODE-A` and `NODE-B`. Initially `NODE-A/SKU-A` has 3 available, 2 safety stock, so only **1 sellable**; `NODE-B/SKU-A` has 10 available, 1 safety stock, so **9 sellable**. Stock will differ after other requests. Every `POST` needs an `Idempotency-Key`; generate a fresh key for each new operation.

```powershell
$a = 'http://localhost:3001'; $b = 'http://localhost:3002'
$cartKey = 'cart-' + [guid]::NewGuid().ToString()
$cart = '{"lines":[{"skuId":"SKU-A","quantity":2},{"skuId":"SKU-B","quantity":1}]}'
$hold = Invoke-RestMethod "$a/reservations" -Method Post -ContentType 'application/json' -Headers @{'Idempotency-Key'=$cartKey} -Body $cart
$hold | ConvertTo-Json -Depth 8
```

Expected: HTTP `201`, a `reservationId`, an `expiresAt` about five minutes ahead, and exact `lines` grouped by node and SKU. `SKU-A` may split across nodes. To see the HTTP status, use `Invoke-WebRequest` with the same arguments. Replay on B with the **same key and body**; it returns the same status, ID, expiry, and JSON body without another hold:

```powershell
Invoke-RestMethod "$b/reservations" -Method Post -ContentType 'application/json' -Headers @{'Idempotency-Key'=$cartKey} -Body $cart
Invoke-RestMethod "$b/reservations/$($hold.reservationId)"
Invoke-RestMethod "$a/inventory?skuId=SKU-A"
```

Check out before expiry. The ordinary mock randomly approves, declines (15%), or returns an ambiguous timeout (5%) for each **new** charge ID. A successful response is HTTP `201` with `orderId` and `shipments`; a decline is HTTP `409 PAYMENT_DECLINED` with released stock. An uncertain payment is reconciled before the final response. PowerShell may throw on a business `409`; its response body contains `error.code`.

```powershell
$checkoutKey = 'checkout-' + [guid]::NewGuid().ToString()
$checkoutBody = @{reservationId=$hold.reservationId} | ConvertTo-Json -Compress
$result = Invoke-RestMethod "$b/checkout" -Method Post -ContentType 'application/json' -Headers @{'Idempotency-Key'=$checkoutKey} -Body $checkoutBody
$result | ConvertTo-Json -Depth 8
Invoke-RestMethod "$a/checkout" -Method Post -ContentType 'application/json' -Headers @{'Idempotency-Key'=$checkoutKey} -Body $checkoutBody
Invoke-RestMethod "$a/orders/$($result.orderId)"
```

The second checkout call replays the exact first result and does not recharge. For deterministic approval or decline, use the isolated Scenario Lab profile below. Postman uses the same URLs, JSON bodies, and `Idempotency-Key` header. Read endpoints: `GET /`, `/ready`, `/inventory` (optional `skuId`, `nodeId`, `q`, `limit`, `offset`), `/reservations/{id}`, and `/orders/{id}`. Unknown IDs return `404`; invalid inputs return JSON errors. Changing the body under a used write key returns `409 IDEMPOTENCY_CONFLICT`.

### Test with your own data

Use new SKU/node IDs so existing stock remains intact. This example adds one node and one SKU with 10 units, 2 protected; it is safe to repeat:

```powershell
@'
INSERT INTO fulfilment_nodes(id) VALUES ('MY-NODE') ON CONFLICT DO NOTHING;
INSERT INTO skus(id) VALUES ('MY-SKU') ON CONFLICT DO NOTHING;
INSERT INTO node_distances(destination_id,node_id,distance_km) VALUES ('DEFAULT','MY-NODE',12) ON CONFLICT DO NOTHING;
INSERT INTO inventory(node_id,sku_id,initial,available,safety_stock)
VALUES ('MY-NODE','MY-SKU',10,10,2) ON CONFLICT DO NOTHING;
'@ | docker compose exec -T db psql -v ON_ERROR_STOP=1 -U aptos_local -d aptos_local
```

Then reserve `{"lines":[{"skuId":"MY-SKU","quantity":2}]}` with a new key. Expect at most 8 sellable units from this row. Repeat-safe inserts deliberately **do not refill** sold or held stock. Use a new ID or an isolated test project for a fresh fixture.

To see the safety limit immediately on a fresh custom row, request 9 units: `POST /reservations` with `{"lines":[{"skuId":"MY-SKU","quantity":9}]}` and a fresh key returns `409 OUT_OF_STOCK`; all 10 available units stay unchanged.

## See your database

With the normal stack running, open PostgreSQL from the project root (no host PostgreSQL installation needed):

```powershell
docker compose exec db psql -U aptos_local -d aptos_local
```

Inside `psql`, type `\dt` to list tables, `SELECT * FROM inventory ORDER BY node_id,sku_id;` to inspect stock, and `\q` to leave. Or run this one command from PowerShell:

```powershell
docker compose exec -T db psql -U aptos_local -d aptos_local -c "SELECT node_id,sku_id,initial,sold,reserved,available,safety_stock,(sold+reserved+available=initial) AS conserved,(available>=safety_stock) AS safety_ok FROM inventory ORDER BY node_id,sku_id;"
```

Both final columns should show `t` on every row. `sold + reserved + available = initial` means units cannot appear or disappear; `available >= safety_stock` protects each node's minimum. The normal demo has **2 SKUs**, so it does not show the 50-SKU load fixture. To view recent orders, run `docker compose exec -T db psql -U aptos_local -d aptos_local -c "SELECT id,state,reservation_id FROM orders LIMIT 10;"`. The React **Inventory** page at <http://localhost:3100> shows the same live counters.

## Tests

Run these in order from the repository root. The test Compose projects have their **own temporary database**; they do not alter your normal demo database or require stopping its server.

**1. Check your live data.**

```powershell
docker compose run --rm check
```

Expected: `All Phase 1 to 3 invariants hold.` This checks stock conservation, safety stock, active holds, confirmed shipments, orders, and provider effects at one database snapshot. If it fails, it prints the affected node/SKU or order.

**2. Run quick regressions** (both replicas, real PostgreSQL, payment, expiry, allocation, replay, and a deterministic crash):

```powershell
docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests
docker compose -p aptos-p1-tests -f compose.test.yaml down --volumes
```

Expected: `# tests 48`, `# pass 48`, `# fail 0`, and `All Phase 1 to 3 invariants hold.` To isolate a phase, use `docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests npm run verify:phase1` (or `verify:phase2`, `verify:phase3`). The crash-only command is `docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests npm run verify:crash`.

**3. Run the full acceptance workload.** This includes the quick regressions and takes roughly 7–8 minutes because it waits six real minutes after killing a replica:

```powershell
docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance
```

Expected: a final `ACCEPTANCE RESULT` line and exit code 0. A failed criterion prints `ACCEPTANCE FAILED` and exits nonzero. The harness seeds **50 SKUs, 200 node/SKU rows, and 1,200 sellable units**. It makes **5,000 checkout HTTP calls** at a configured maximum of 64 simultaneous calls; it does **not** start 5,000 calls at the same instant. It also makes 5,000 shopper reservation attempts, many of which correctly run out of stock. All calls, retries, and outcomes are counted separately in the report. The harness kills one of its **isolated API replicas** after a provider charge; your normal UI and replicas stay running. It checks cleanup 360 seconds after the kill.

**4. Read the saved result** in PowerShell. The run writes `verification/acceptance-results.json` and an operation ledger:

```powershell
$r = Get-Content .\verification\acceptance-results.json -Raw | ConvertFrom-Json
$r.initialInventory.rows | Format-Table nodeId,skuId,initial,safetyStock,sellable
[pscustomobject]@{
  seed=$r.seed; stockRows=$r.initialInventory.rows.Count; initialSellable=$r.initialInventory.sellable
  checkoutCalls=$r.checkout.initialHttpCalls; validHoldCheckouts=$r.checkout.validHoldOriginals
  duplicateCheckoutCalls=$r.checkout.sameKeyDuplicates; peakConcurrency=$r.checkout.peakConcurrency
  unresolved=$r.checkout.unresolved; replayKeys=$r.replay.keys; replayMismatches=$r.replay.mismatches
  replayChangedState=(-not $r.replay.durableStateUnchanged); killedSignal=$r.crash.signal
  recoveredOrders=$r.crash.recovered.orders; chargeEffects=$r.crash.recovered.effects
  secondsSinceKill=$r.cleanup.secondsSinceKill; reservedAtSixMinutes=$r.cleanup.reserved
  invariants=$r.final.invariants; optimizerSplit=$r.benchmark.optimized.splitRate
  greedySplit=$r.benchmark.greedy.splitRate
} | Format-List
```

The 200 printed rows are the **initial** load fixture. The load database is temporary; its **final** per-row checks are run by `harness/invariants.js` and summarized as `invariants = PASS`. The final stock check also matches sold counters to confirmed shipment rows. The allocation integration tests verify that proposed plans are rechecked against available stock under row locks before commit; a final balance by itself would not prove that timing.

**5. Run the allocation comparison alone**, if you want its printed split rates without the full load run:

```powershell
docker run --rm -v "${PWD}:/app" -w /app node:22.22.0-bookworm-slim node harness/compare.js
```

**6. Remove only the disposable acceptance project** after inspecting its report. The saved JSON report remains in `verification/`.

```powershell
docker compose -p aptos-p1-accept -f compose.test.yaml down --volumes
```

### What each acceptance check proves

| Requirement | Where to look after step 3 |
| --- | --- |
| 50 SKUs, about 1,200 sellable units, 5,000 checkout calls | `initialInventory.rows` (200 rows), `initialInventory.sellable`, `checkout.initialHttpCalls`, `checkout.peakConcurrency` |
| `sold + reserved + available = initial` and safety stock at every row | `final.invariants = PASS`; step 1 SQL shows each live demo row |
| No order allocated without stock | `final.invariants = PASS` cross-checks sold units and shipments; `test/allocation.integration.test.js` tests fresh stock validation during competing checkouts |
| 500 random key replays preserve responses and effects | `replay.keys = 500`, `replay.mismatches = 0`, `replay.durableStateUnchanged = true` |
| Replica killed during checkout, survivor completes it | `crash.signal = SIGKILL`, `crash.recovered.orders = 1`, `crash.recovered.effects = 1` |
| Six-minute cleanup | `cleanup.secondsSinceKill >= 360`, `cleanup.reserved = 0`, `final.invariants = PASS` |
| Allocation no worse than greedy, strictly better for Level 2 | `benchmark.optimized.splitRate <= benchmark.greedy.splitRate`; strict `<` is the Level 2 result |

### Worked examples

| Assessment behavior / worked example | Expected result | Check |
| --- | --- | --- |
| Atomic five-minute hold | Assessment example: 10 available → 7 available + 3 reserved; after expiry → 10 available + 0 reserved, without release API | `test/integration.test.js` tests the same transition with an 8-unit fixture and verifies the database TTL; Scenario Lab **Abandoned reservation** uses the real five-minute worker |
| Last-unit race on two replicas | One `201`, one `409 OUT_OF_STOCK`; one held unit, then one sold unit after checkout | `test/integration.test.js` last-unit test; `test/checkout.test.js` last-unit checkout; isolated Scenario Lab **Last-unit race** |
| Safety stock | Node with 3 available and 2 protected supplies at most 1; remaining demand uses another node or gets `OUT_OF_STOCK` | `test/integration.test.js` multi-SKU/safety test; Scenario Lab **Safety stock** |
| Declined payment | `PAYMENT_DECLINED`, stock restored once, no shipment or sale | `test/checkout.test.js` decline test; isolated Scenario Lab **Payment decline** |
| Unknown payment | `PAYMENT_UNKNOWN` protects the hold; lookup confirms and sells or definitively fails and releases | `test/checkout.test.js` both `timeout_*` tests; isolated Scenario Lab **Timeout with/without charge** |
| Same-key in-flight replay | Same HTTP status and full body, one order/charge; changed payload conflicts | `test/integration.test.js` overlap test; `test/checkout.test.js` same-key test; Scenario Lab **Idempotent replay** |
| Fewest shipments before distance | W1 10 km has A+B; S7 5 km has C; W2 40 km has A+B+C: **W2 alone** wins | `test/allocation.unit.test.js`, `test/allocation.integration.test.js`; isolated Scenario Lab **W2 fixture** |
| Crash after provider commit | Other replica reclaims lease; one charge effect, one order/allocation, no leaked hold | `npm run verify:crash` command above; full acceptance crash gate |

The exact 10→7→10 figures are an isolated fixture; ordinary demo counters differ. The tests also cover no partial cart hold, stale plans, cross-replica checkout competition, refund compensation, provider lookup failures, safety constraints, and rollback/replay.

### Reviewer UI and deterministic scenarios

Open <http://localhost:3100> for **Overview**, **Reserve & Checkout**, **Inventory**, **Scenario Lab**, and **API Explorer**. Ordinary UI requests use real services and ordinary payment probabilities. Deterministic Scenario Lab runs against a **separate temporary project**:

```powershell
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml up --build -d reviewer
docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml run --rm review-seed
```

Open <http://localhost:3110>. This profile has isolated approval, decline, unknown-payment, W2 allocation, and refund fixtures. Browser tests: `docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml run --build --rm playwright`. Clean only this profile: `docker compose -p aptos-review-scenarios -f compose.test.yaml -f compose.ui-test.yaml down --volumes`. Crash/load tests stay in the CLI.

### Allocation comparison and full acceptance

The step 5 benchmark uses identical independent fixtures and excludes infeasible carts. The optimizer ranks fewest shipping nodes, then shortest sum of node distances in kilometres, then stable node IDs. Search stops after 10,000 states; a feasible original hold is the fallback, and a budget-limited result does not claim optimality.

The runner seeds 50 SKUs and 1,200 sellable units, makes 5,000 shopper reservation attempts, then **5,000 checkout HTTP calls** (valid-hold originals plus same-key duplicates, counted separately). It checks 500 random key replays, kills one replica at an observable post-charge barrier, waits six minutes without new holds, then checks zero reserved units and all invariants. See `harness/full-acceptance.js` and the generated report for the exact mix, concurrency, retries, and timing.

## Results After Running the Acceptance Harness

Latest saved run: **2026-12-04**, seed **41329**, from `verification/acceptance-results.json`. All **48 regression tests passed**; **0 failed, 0 skipped**. The checkout workload made **5,000 total HTTP calls** with a measured peak of **64 simultaneous calls**; it did not run 5,000 simultaneously.

| Aptos P1 Definition of Done | Actual result | Verification |
| --- | --- | --- |
| 5,000 checkouts across 50 SKUs, about 1,200 sellable units; `sold + reserved + available = initial` for every node/SKU | 50 SKUs, 200 stock rows, 1,200 initial sellable units. 5,000 reservation requests: **416 held**, **4,584 out of stock**. 5,000 checkout calls: **375 unique**, **4,625 same-key duplicates**; **310 confirmed**, **59 declined**, **6 payment failed**, **0 unresolved** unique operations. Final invariants **PASS**; no oversell violation. | **PASS** |
| No node below safety stock; no order allocated to a node without stock | Final stock, active-hold, and sold-versus-shipment checks passed. Contested-stock integration tests revalidate allocation under inventory locks before sale. | **PASS** |
| Replay 500 random idempotency keys with identical responses and no new orders | **500 keys**, **0 response mismatches**; durable state, including orders and provider effects, unchanged. | **PASS** |
| Kill one replica mid-run; after six minutes, reserved stock is zero and invariants hold | Post-charge **SIGKILL**; survivor confirmed **1 order, 1 payment effect** despite **2 submissions** with the same charge ID. At **360.01 s**: **0 reserved units**, **0 open orders**; final invariants **PASS**. | **PASS** |
| Split-shipment rate at or below greedy; strictly below for Level 2 | Same 8 feasible fixtures: greedy **7/8 = 87.5%**, optimized **1/8 = 12.5%**; **85.71% relative reduction**. One infeasible fixture excluded; zero budget-limited searches. | **PASS, Level 2** |

| Measured performance | p50 | p95 | p99 | Throughput |
| --- | ---: | ---: | ---: | ---: |
| Reservations (5,000 attempts) | 11 ms | 79 ms | 146 ms | ~1,810.9 requests/s over the recorded 2.761 s reservation window |
| Checkout (5,000 HTTP calls) | 15 ms | 7,890 ms | 10,331 ms | ~96.8 calls/s over the recorded 51.656 s checkout window |

Reported acceptance workload duration: **366 s** from reservation start through final checks, including the six-minute cleanup wait; regression/setup time precedes this timer. Throughput is calculated from the recorded request counts and window durations.

Reproduce from the project root:

```powershell
docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance
```

## Structure and completion levels

| Area | Files |
| --- | --- |
| API entry and HTTP routes | `src/server.js`, `src/routes/`, `src/controllers/`, `src/views/` |
| Reservation and stock transactions | `src/models/`, `src/services/`, `src/config/database.js` |
| Checkout saga, allocation, workers | `src/services/checkout-service.js`, `src/services/allocation-service.js`, `src/workers/` |
| Schema and deployment | `migrations/`, `compose.yaml`, `compose.test.yaml` |
| Payment mock, fixtures, invariant and load harness | `harness/` |
| Tests and React UI | `test/`, `ui/` |

**Level 1:** autonomous expiry, two-replica no-oversell, decline undo, and required idempotency keys are implemented and tested above. **Level 2:** unknown-payment reconciliation, bounded allocation beating the greedy baseline, and post-`SIGKILL` recovery are implemented and tested above. **Level 3 is optional and not implemented:** hot-SKU throughput optimization and a “why this node” explanation API. The 5,000-call, 500-replay, six-minute cleanup, conservation, and split-rate checks run in the full command above.

Stock rule: for each (node, SKU), `sold + reserved + available = initial` and `available >= safety_stock`. Targeted rows are locked in canonical order; provider calls happen after the durable checkout claim commits. A stable charge ID makes resubmission safe after a crash. Either replica can reclaim an expired worker lease. At sale commit, held stock is atomically converted or reassigned to the shipment rows. See `consistency.md` for the full contract.
