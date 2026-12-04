# Aptos P1 Project Analysis & Status Report (All Phases 1–4 Complete)

**Workspace:** `c:\work\Aptos_Assignment`  
**Package:** `aptos-p1` v`1.0.0` (Node.js `>=22`, ESM `"type": "module"`)  
**Git State:** Branch `main` (HEAD `46baa5d` `phase 1 and phase 2`, with uncommitted working-tree changes implementing MVC refactoring, Phase 3, Phase 4, documentation, and packaging tools)  
**Report Date:** 2026-12-04

---

## 1. Executive Summary

The **Aptos P1 Inventory Allocation** backend is now **feature-complete across all four phases** defined in [consistency.md](file:///c:/work/Aptos_Assignment/consistency.md), and has been refactored from its initial flat `src/` layout into a modular **MVC + Services + Workers + Integrations** architecture:

- **Phase 1 (Complete):** Atomic multi-SKU reservations (`POST /reservations`), safety-stock protection, cross-replica last-unit race safety, SHA-256 normalized idempotency, up to 5 optimistic stale-plan retries + locked shortage revalidation, and background 5-minute TTL expiry (`FOR UPDATE SKIP LOCKED`).
- **Phase 2 (Complete):** Durable checkout (`POST /checkout`), transactional saga (`PAYMENT_PENDING` → `PAYMENT_UNKNOWN` / `PAID` / `REFUND_PENDING` → terminal states), PostgreSQL lease + `claim_token` fencing, independent `mock_provider` ledger with 15% declines and 5% ambiguous timeouts, permanent post-charge compensation (`fulfilment_enabled = false` → `REFUNDED`), and `SIGKILL` crash-recovery proof.
- **Phase 3 (Complete):** Distance-aware fulfilment optimization (`migrations/003_distances.sql`, `allocation-model.js`, `allocation-service.js`), bounded branch-and-bound subset search (`DEFAULT_MAX_STATES = 10,000`) minimizing shipment count then total distance (`km`) then UTF-8 node ID, and lock-safe checkout reassignment (`available += H - T`, `reserved -= H`, `sold += T`) with automatic fallback to the original hold if proposed stock becomes stale.
- **Phase 4 (Complete):** Full acceptance workload runner (`harness/full-acceptance.js`) and deterministic greedy comparison (`harness/compare.js`, `harness/greedy-baseline.js`), backed by recorded artifacts in `verification/acceptance-results.json` (45/45 regressions, 5,000 reservation attempts, 5,000 checkout HTTP calls, gated mid-wave `SIGKILL`, 6-minute survivor-only cleanup to `0` reserved / `0` open orders, 500 cross-replica key replays with unchanged durable SHA-256 digest, and `12.5%` vs `87.5%` greedy split rate).
- **Documentation & Packaging (Added):** 12-page design document (`docs/design.md` → `docs/Aptos_P1_Design.pdf` via `docs/render_design.py`), acceptance traceability matrix (`docs/acceptance-checklist.md`), historical Phase 1–3 notes (`docs/phase1-3-verification-history.md`), and submission ZIP builder (`tools/package_submission.py`).

No application source, migration, harness, or test files were modified during this analysis (only `report.md` was updated).

---

## 2. Full Repository & Architecture Inventory

### Root & Container Files
| File | Purpose |
| --- | --- |
| [package.json](file:///c:/work/Aptos_Assignment/package.json) | ESM config (`node >=22`), direct deps (`express ^5.1.0`, `pg ^8.16.3`), and scripts: `start`, `migrate`, `seed`, `test`, `test:unit`, `check`, `verify`, `verify:phase1`, `verify:phase2`, `verify:phase3`, `verify:crash`, `compare`, `verify:full`. |
| [package-lock.json](file:///c:/work/Aptos_Assignment/package-lock.json) | Locked dependency tree (35,497 bytes). |
| [Dockerfile](file:///c:/work/Aptos_Assignment/Dockerfile) | `node:22.22.0-bookworm-slim` image running `npm ci --omit=dev` as non-root `node` user on port `3000`. |
| [compose.yaml](file:///c:/work/Aptos_Assignment/compose.yaml) | Demo/reviewer stack (`aptos-p1`): `db` (`postgres:18.1-bookworm` + `inventory_data` volume), `migrate`, `payment` (internal `:4000`), `api1` (`127.0.0.1:${API1_PORT:-3001}:3000`), `api2` (`127.0.0.1:${API2_PORT:-3002}:3000`), plus `tools`-profile `seed` and `check`. |
| [compose.test.yaml](file:///c:/work/Aptos_Assignment/compose.test.yaml) | Isolated test & acceptance stack (`aptos-p1-tests`): `tmpfs` PostgreSQL (`aptos_phase1_test`), `migrate`, `payment` (`MOCK_TEST_CONTROLS=1`), `api1`/`api2` (`CHECKOUT_TEST_HOOKS=1`), `tests` (`npm run verify`), and `acceptance` (`node harness/full-acceptance.js`, mounts `./verification:/results`). |
| [consistency.md](file:///c:/work/Aptos_Assignment/consistency.md) | Authoritative engineering consistency contract updated with Phase 3 delta math (`H`/`T`) and Phase 4 acceptance criteria. |
| [README.md](file:///c:/work/Aptos_Assignment/README.md) | Full operational runbook, Phase 1–4 behavior docs, and recorded Phase 4 acceptance measurements. |
| [.gitignore](file:///c:/work/Aptos_Assignment/.gitignore) / [.dockerignore](file:///c:/work/Aptos_Assignment/.dockerignore) | Excludes `node_modules`, `.local-pg`, `*.log`, `.env`, `verification` (plus `.git` in `.dockerignore`). |

### Database Migrations (`migrations/`)
| File | Schema Additions |
| --- | --- |
| [001_inventory.sql](file:///c:/work/Aptos_Assignment/migrations/001_inventory.sql) | `fulfilment_nodes`, `skus`, `inventory` (conservation + safety-stock + nonnegativity `CHECK`s), `idempotency_records`, `reservations`, `reservation_lines`, partial index `reservations_expiry`. |
| [002_checkout.sql](file:///c:/work/Aptos_Assignment/migrations/002_checkout.sql) | `fulfilment_nodes.fulfilment_enabled`, `orders` (unique `reservation_id`, `charge_id`, `refund_id`, lease/token `CHECK`s), `shipment_lines`, `order_events`, partial index `orders_due`. |
| [003_distances.sql](file:///c:/work/Aptos_Assignment/migrations/003_distances.sql) | `destinations` (seeded `'DEFAULT'`), `node_distances` (`destination_id`, `node_id`, finite nonnegative `distance_km`), plus `100` km backfill for preexisting nodes. |

### Refactored MVC Application (`src/`)
| Layer | Files | Responsibilities |
| --- | --- | --- |
| **Entrypoint / Migrations** | [server.js](file:///c:/work/Aptos_Assignment/src/server.js), [app.js](file:///c:/work/Aptos_Assignment/src/app.js), [migrate.js](file:///c:/work/Aptos_Assignment/src/migrate.js) | Process startup, optional `worker-gate` hook (`CHECKOUT_TEST_HOOKS=1`), worker launch, `SIGTERM`/`SIGINT` drain, Express setup (`32kb` JSON limit), advisory-locked (`710001`) SQL migrations. |
| **Config** | [database.js](file:///c:/work/Aptos_Assignment/src/config/database.js) | `createPool()` (`max: 20`, `connectionTimeoutMillis: 5000`, `statement_timeout: 15000`, `idle_in_transaction_session_timeout: 20000`) and `transaction(pool, work)`. |
| **Routes** | [health-routes.js](file:///c:/work/Aptos_Assignment/src/routes/health-routes.js), [reservation-routes.js](file:///c:/work/Aptos_Assignment/src/routes/reservation-routes.js), [checkout-routes.js](file:///c:/work/Aptos_Assignment/src/routes/checkout-routes.js) | Mounts `GET /ready`, `POST /reservations`, and `POST /checkout`. |
| **Controllers** | [health-controller.js](file:///c:/work/Aptos_Assignment/src/controllers/health-controller.js), [reservation-controller.js](file:///c:/work/Aptos_Assignment/src/controllers/reservation-controller.js), [checkout-controller.js](file:///c:/work/Aptos_Assignment/src/controllers/checkout-controller.js) | Validates input via services, manages `AbortController` on client socket close for `POST /checkout`, delegates to models, and renders via `jsonView`. `/ready` checks both migration `003_distances.sql` and `PAYMENT_URL/ready`. |
| **Views & Errors** | [json-view.js](file:///c:/work/Aptos_Assignment/src/views/json-view.js), [http-error.js](file:///c:/work/Aptos_Assignment/src/errors/http-error.js), [checkout-errors.js](file:///c:/work/Aptos_Assignment/src/errors/checkout-errors.js), [error-handlers.js](file:///c:/work/Aptos_Assignment/src/middleware/error-handlers.js) | Standardized JSON success/error/readiness responses, `404 NOT_FOUND`, `400 INVALID_REQUEST` for malformed/oversized JSON, and `503 SERVICE_UNAVAILABLE` fallback. |
| **Services** | [cart-service.js](file:///c:/work/Aptos_Assignment/src/services/cart-service.js), [allocation-service.js](file:///c:/work/Aptos_Assignment/src/services/allocation-service.js), [checkout-service.js](file:///c:/work/Aptos_Assignment/src/services/checkout-service.js) | Pure cart normalization/fingerprinting & provisional `planHold()`, pure bounded Phase 3 subset optimizer (`optimizeAllocation`, `scorePlan`, `validatePlan`), and stateless checkout polling (`75ms` interval, `25s` timeout → `503 CHECKOUT_PENDING`). |
| **Models** | [reservation-model.js](file:///c:/work/Aptos_Assignment/src/models/reservation-model.js), [checkout-model.js](file:///c:/work/Aptos_Assignment/src/models/checkout-model.js), [allocation-model.js](file:///c:/work/Aptos_Assignment/src/models/allocation-model.js) | Lock-ordered SQL transactions (`reserve`, `claimCheckout`, `claimWork`, `applyResult`) and unlocked snapshot reader (`readAllocationProposal`) for the Phase 3 optimizer. |
| **Workers & Integrations** | [expiry-worker.js](file:///c:/work/Aptos_Assignment/src/workers/expiry-worker.js), [checkout-worker.js](file:///c:/work/Aptos_Assignment/src/workers/checkout-worker.js), [payment-client.js](file:///c:/work/Aptos_Assignment/src/integrations/payment-client.js) | Non-overlapping expiry loop (`1000ms`, `50`/sweep), 2-slot checkout saga loop (`100ms`, `10s` lease, `1.5s` HTTP timeout, `200ms–2s` exponential backoff), and provider HTTP client. |

### Harness, Tests, Docs & Tools
| Directory | Files | Purpose |
| --- | --- | --- |
| **Harness (`harness/`)** | `payment-provider.js`, `provider-schema.sql`, `test-controls.sql`, `worker-gate.js`, `fixtures.js`, `invariants.js`, `check.js`, `seed.js`, `processes.js`, `verify.js`, `greedy-baseline.js`, `compare.js`, `full-acceptance.js` | Independent payment mock, guarded SQL test controls & crash gate, repeatable-read invariant checker, grouped test runner (`verify.js`), greedy baseline & deterministic comparison (`compare.js`), and 5,000-call acceptance suite (`full-acceptance.js`). |
| **Tests (`test/`)** | `unit.test.js` (3), `worker.test.js` (1), `readiness.test.js` (1), `integration.test.js` (16), `checkout.test.js` (12), `recovery.test.js` (1), `allocation.unit.test.js` (5), `allocation.integration.test.js` (5), `comparison.test.js` (1) | **45 total tests** across Phases 1–3 (`21` Phase 1 + `13` Phase 2 + `11` Phase 3). |
| **Docs & Tools (`docs/`, `tools/`)** | [design.md](file:///c:/work/Aptos_Assignment/docs/design.md), [Aptos_P1_Design.pdf](file:///c:/work/Aptos_Assignment/docs/Aptos_P1_Design.pdf), [render_design.py](file:///c:/work/Aptos_Assignment/docs/render_design.py), [acceptance-checklist.md](file:///c:/work/Aptos_Assignment/docs/acceptance-checklist.md), [phase1-3-verification-history.md](file:///c:/work/Aptos_Assignment/docs/phase1-3-verification-history.md), [package_submission.py](file:///c:/work/Aptos_Assignment/tools/package_submission.py) | 12-page architectural design report + PDF renderer, acceptance traceability checklist, Phase 1–3 audit log, and submission ZIP packager (`AmanKundal_P1.zip`). |
| **Verification Artifacts (`verification/`)** | `acceptance-results.json`, `operation-ledger.json`, `extraction-path.txt`, `full-*.log`, `quick-final.log` | Ignored generated outputs from Phase 4 acceptance runs (seed `41329`). |

---

## 3. End-to-End Runtime Architecture & Phase Details

### Runtime Topology
```text
             Clients / Acceptance Harness
                    │            │
                    ▼            ▼
             ┌──────────┐  ┌──────────┐
             │   api1   │  │   api2   │   Express 5 replicas (MVC + workers)
             └────┬─────┘  └─────┬────┘
                  │  HTTP (1.5s) │
                  ├──────────────┴──────────────┐
                  ▼                             ▼
        ┌───────────────────┐         ┌──────────────────┐
        │   PostgreSQL 18   │◄────────│  payment (mock)  │
        │  public +         │         │  mock_provider   │
        │  mock_provider    │         │  (own pool/tx)   │
        └───────────────────┘         └──────────────────┘
```

### Phase 1 — Reservations, Idempotency & Expiry
- **Normalization (`src/services/cart-service.js`):** Validates nonblank `Idempotency-Key` (`1..200` chars), `1..100` cart lines, `skuId` pattern `^[A-Za-z0-9_-]{1,100}$`, positive 32-bit integers (`<= 2,147,483,647`), merges duplicate SKUs, sorts lexicographically, and produces a SHA-256 `fingerprint`.
- **Optimistic Reservation Transaction (`src/models/reservation-model.js`):**
  - Reads `inventory` outside any transaction and runs `planHold()` in ascending `(node_id, sku_id)` UTF-8 C-collation order.
  - Inside `transaction()`, inserts `('reservations', key, fingerprint)` into `idempotency_records` with `ON CONFLICT DO NOTHING`. Overlapping callers block on the PK until commit/rollback and verify fingerprint equality (`409 IDEMPOTENCY_CONFLICT` on mismatch).
  - Locks planned rows `FOR UPDATE` in ascending `(node_id, sku_id)` order; retries up to 5 times on `StalePlan`, serialization (`40001`), or deadlock (`40P01`) before returning `503 RESERVATION_BUSY`.
  - On apparent shortage (`!plan`), locks all candidate rows for requested SKUs `FOR UPDATE` in canonical order; if capacity actually exists, retries; otherwise commits `409 OUT_OF_STOCK` for replay.
  - Sets `expires_at = clock_timestamp() + interval '5 minutes'` after acquiring locks, updates `available`/`reserved`, inserts `reservation_lines`, and stores `201` in `idempotency_records`.
- **Expiry Worker (`src/workers/expiry-worker.js`):** Polls every `1000ms` (up to 50 holds/sweep, one transaction per hold) using `FOR UPDATE SKIP LOCKED` on `state = 'HELD' AND expires_at <= clock_timestamp()`, locks `inventory` in `(node_id, sku_id)` order, restores `available`, and sets `state = 'EXPIRED'`.

### Phase 2 — Durable Checkout, Saga Recovery & Mock Payment Provider
- **Checkout Claim & Stateless Polling (`src/models/checkout-model.js`, `src/services/checkout-service.js`):**
  - `claimCheckout()` atomically claims `('checkout', key)` in `idempotency_records`, locks the reservation `FOR UPDATE`, evaluates `expires_at <= clock_timestamp()` *after* locking, and either stores terminal `409` (`RESERVATION_NOT_FOUND`, `RESERVATION_EXPIRED`, `RESERVATION_CLAIMED`) or inserts an `orders` row (`PAYMENT_PENDING`, stable `charge_id`, `amount = sum(quantity) * 100` cents), transitions reservation to `CHECKOUT_PENDING`, and appends `order_events`.
  - `checkout()` polls `idempotency_records` every `75ms` for up to `25s` without holding a DB client or lock, aborting cleanly on client disconnect (`AbortSignal`) or returning `503 CHECKOUT_PENDING`.
- **Saga Worker & Lease Fencing (`src/workers/checkout-worker.js`, `src/models/checkout-model.js`):**
  - Each replica runs 2 concurrent slots every `100ms`. `claimWork()` acquires 1 due/expired-lease row (`FOR UPDATE SKIP LOCKED`), assigns a fresh UUID `claim_token` and `lease_until` (`+10s`), and increments `attempts`.
  - `providerCall()` runs outside any DB transaction (`1500ms` timeout).
  - `applyResult()` acquires locks in deadlock-free order: `idempotency_records` → `orders` → `reservations` → canonical `(node_id, sku_id)` `inventory`, fencing stale workers by asserting `order.claim_token === claim.claim_token && order.state === claim.state && lease_until > clock_timestamp()`.
  - `PAYMENT_PENDING` / `PAYMENT_UNKNOWN`: `APPROVED` → `PAID`; `DECLINED` → `PAYMENT_DECLINED` (releases stock + `409`); `NO_CHARGE` → `PAYMENT_FAILED` (releases stock + `409`); timeouts/404/5xx → `PAYMENT_UNKNOWN` with persisted backoff `min(2000, 100 * 2^min(attempts, 5))` ms.
  - `REFUND_PENDING`: Retries `POST /refunds/:refund_id` until `REFUNDED`, then releases stock, sets reservation `RELEASED`, sets order `REFUNDED`, and stores `409`.
- **Independent Mock Provider (`harness/payment-provider.js`):** Uses its own pool (`PROVIDER_DATABASE_URL || DATABASE_URL`) and `mock_provider` schema (`charges`, `charge_effects`, `refunds`). New charges roll `15%` `DECLINED`, `5%` `2000ms` delayed timeout (50/50 `APPROVED` vs `NO_CHARGE`), and `80%` immediate `APPROVED`. Guarded SQL fixtures (`MOCK_TEST_CONTROLS=1`, `CHECKOUT_TEST_HOOKS=1`) enable deterministic timeout, lookup-error, lost-refund-response, and `SIGKILL` crash testing.

### Phase 3 — Optimal Allocation Search & Checkout Reassignment
- **Distance Model (`migrations/003_distances.sql`, `harness/seed.js`):** Adds `destinations` (`'DEFAULT'`) and `node_distances` (`distance_km >= 0`, finite). Existing nodes migrate at `100` km; `seed.js` initializes `NODE-A` at `10` km and `NODE-B` at `40` km.
- **Snapshot Reader (`src/models/allocation-model.js`):** Executes a single consistent SQL read for all nodes carrying any SKU in the reservation, computing per-(node, SKU) usable capacity as `available - safety_stock + own_held` (excluding other carts' `reserved` units). Rejects missing/non-finite distances. Returns `null` if any held node has `fulfilment_enabled = false` (handing off to Phase 2 `REFUND_PENDING` compensation).
- **Bounded Subset Search (`src/services/allocation-service.js`):**
  - Pure function `optimizeAllocation({ cart, nodes, hold, maxStates = 10000 })`.
  - Seeds incumbent with the current `hold` (which must pass `validatePlan`).
  - Searches subset sizes `1 .. incumbent.shipmentCount` in increasing cardinality, pruning any branch where `selected + remaining` nodes cannot cover every SKU's demand.
  - For each fixed subset, `construct()` allocates each SKU from the nearest selected node first (tie-breaking by UTF-8 `Buffer.compare` on `nodeId`).
  - Ranks feasible plans lexicographically by: `(1) fewest shipping nodes -> (2) shortest sum of node distances (each used node counted once) -> (3) sorted UTF-8 node IDs`.
  - Stops at `maxStates`, returning the best feasible incumbent and `optimalityProven: false`.
- **Atomic Reassignment Transaction (`src/models/checkout-model.js`):**
  - Under `PAID`, `lockedLines()` locks the reservation and the sorted `(node_id, sku_id)` union of original held rows and proposed shipment rows.
  - Reconstructs live per-node usable capacities (`available - safety_stock + own_held`) for `fulfilment_enabled` nodes, validates `outcome.proposal.lines` via `validatePlan`, and transparently falls back to `held` if another transaction consumed the proposed stock.
  - Applies the single-transaction delta `available += H - T`, `reserved -= H`, `sold += T` across all affected rows (`H` = original cart hold, `T` = final shipment quantity), inserts `shipment_lines`, sets reservation `CONSUMED`, sets order `CONFIRMED`, and stores `201` with the actually committed shipment lines.

### Phase 4 — Full Acceptance Workload & Greedy Baseline Comparison
- **Deterministic Greedy Comparison (`harness/greedy-baseline.js`, `harness/compare.js`):** Evaluates 9 fixtures (5× `W2-example`, `agree-single`, `equal-count-distance`, `multi-unit-split`, plus 1 `infeasible` excluded from rates). `greedyBaseline()` takes each SKU in sorted order from nearest eligible nodes; `comparePlanners()` compares both on identical sellable snapshots.
- **Full Acceptance Runner (`harness/full-acceptance.js`):**
  1. Runs all 45 Phase 1–3 regressions via `harness/verify.js` (requires `0` skipped, `0` failed).
  2. Creates an isolated database (`aptos_phase1_test_load<uuid>`), migrates, starts `payment` + `load-left` + `load-right`, and seeds 50 SKUs × 4 nodes (`LOAD-S1` 5 km 6/2, `LOAD-S2` 25 km 10/2, `LOAD-W1` 10 km 8/2, `LOAD-W2` 40 km 8/2 = **1,600 initial / 400 safety / 1,200 sellable** units).
  3. Sends **5,000 reservation attempts** (seed `41329`, 1–3 SKUs, 1–3 qty, 65% skew to 10 popular SKUs, concurrency `40`), keeping ~10% of holds abandoned for natural expiry.
  4. Sends **5,000 initial checkout HTTP calls** (all non-abandoned valid holds once, remainder concurrent same-key duplicates, concurrency `64`), plus deterministic fixtures (`approve`, `timeout_charge`, `timeout_no_charge`) and a persisted `worker_gates` crash gate.
  5. Verifies provider `charge_effects` + `PAYMENT_PENDING` state at the gate, sends **`SIGKILL`** to the owning replica mid-wave, routes remaining/retry traffic to the survivor, and verifies the crashed order confirms once with `1` charge effect and `>= 2` submissions.
  6. Holds **no new holds** and runs **only the surviving replica** for **360 seconds** (`CLEANUP_MS`), asserting `reserved = 0`, `openOrders = 0`, and `checkInvariants(pool) === []`.
  7. Restarts the killed replica, takes a full `durableDigest()` SHA-256 across 9 tables, replays **500 sampled completed keys** across the opposite replica (concurrency `40`), asserts `0` status/body mismatches and an unchanged `durableDigest`, re-runs `checkInvariants()`, verifies `comparePlanners()`, and writes `verification/acceptance-results.json` and `verification/operation-ledger.json`.

---

## 4. Verification Results

### Checks Executed Directly During This Analysis (Read-Only, Stateless)
1. **All 11 stateless unit/comparison tests** (`node --test test/unit.test.js test/worker.test.js test/readiness.test.js test/allocation.unit.test.js test/comparison.test.js`):
   - **11/11 passed, 0 failed** (`508 ms`).
   - Covered: cart normalization/splitting/C-collation (3), expiry worker retry/non-overlap/drain (1), `/ready` migration + provider checks (1), Phase 3 optimizer (`W2` single-node vs `W1+S7`, distance/ties, budget cutoff, exhaustive 16-mask verification) (5), and strict split-rate improvement over greedy baseline (1).
2. **Deterministic Planner Comparison (`npm run compare`):**
   - `Feasible carts: 8; excluded infeasible: 1`
   - `greedy: split-shipment 7/8 = 0.8750; shipments 15; total distance 101 km`
   - `optimized: split-shipment 1/8 = 0.1250; shipments 9; total distance 270 km`
   - `Search state bound: 10000; budget-limited searches: 0`
3. **Syntax Check (`node --check` on all `.js` files in `src/`, `harness/`, `test/`):**
   - **All files passed** with exit code `0`.

### Recorded Full Phase 4 Acceptance Run ([verification/acceptance-results.json](file:///c:/work/Aptos_Assignment/verification/acceptance-results.json))
The full containerized acceptance run (`seed: 41329`, database `aptos_phase1_test_load152b7bb28a94428eb6d7aeb9b363e009`) recorded the following verified results:

| Check / Metric | Measured Result |
| --- | --- |
| **Phase 1–3 Regressions** | **45/45 passed**, `0` skipped, `0` failed |
| **Initial Stock** | `200` node/SKU rows, `1,200` sellable units across `50` SKUs & `4` nodes |
| **Reservation Wave** | `5,000` requests (`peakConcurrency: 40`, `2,500` per replica): `426` `201:HELD`, `4,574` `409:OUT_OF_STOCK`, `8` retries (`RESERVATION_BUSY`), p50 `15 ms`, p95 `96 ms`, p99 `259 ms` |
| **Abandoned Holds** | `42` holds left untouched for natural 5-minute expiry |
| **Checkout Wave** | `5,000` initial HTTP calls (`384` unique valid-hold originals, `4,616` same-key duplicates, `0` expired/missing fixture calls, `peakConcurrency: 64`); `33` survivor / `32` killed-replica calls before kill (`4,968` / `32` total); `31` transport retries after kill, `0` unresolved |
| **Checkout Outcomes & Latency** | Total calls: `3,998` `201:CONFIRMED`, `832` `409:PAYMENT_DECLINED`, `170` `409:PAYMENT_FAILED` (distinct orders: `307` confirmed, `64` declined, `13` failed); p50 `18 ms`, p95 `10,112 ms`, p99 `13,329 ms`, duration `68,003 ms` |
| **Crash Proof (`SIGKILL`)** | Owner `load-right` killed at `2026-12-04T10:02:17.515Z` after `charge_effects = 1` & `PAYMENT_PENDING`; survivor `load-left` reclaimed lease and confirmed (`orders = 1`, `effects = 1`, `submissions = 2`, `shipped = 2`, `originalKeyReplay = true`) |
| **6-Minute Cleanup (Survivor Alone)** | Checked at `360.024s` post-kill: `reserved = 0`, `openOrders = 0`, invariants `PASS` |
| **500-Key Cross-Replica Replay** | `500` distinct completed keys (`106` checkout `201`, `13` `PAYMENT_FAILED`, `64` `PAYMENT_DECLINED`, `108` reservation `201`, `209` `OUT_OF_STOCK`), `peakConcurrency: 40`, `0` mismatches, `durableStateUnchanged: true` |
| **Final Invariants & Duration** | `PASS`; total acceptance runtime `365s` (from reservation start) |

---

## 5. Known Limits & Remaining Operational Checklist

Per [docs/design.md](file:///c:/work/Aptos_Assignment/docs/design.md), [docs/acceptance-checklist.md](file:///c:/work/Aptos_Assignment/docs/acceptance-checklist.md), and [README.md](file:///c:/work/Aptos_Assignment/README.md):

1. **Git Working Tree State:** Phase 3, Phase 4, MVC refactoring, `docs/`, and `tools/` are currently uncommitted in the working tree on top of commit `46baa5d`.
2. **Deferred Packaging Verification:** [docs/acceptance-checklist.md](file:///c:/work/Aptos_Assignment/docs/acceptance-checklist.md) notes that creating and verifying extraction/acceptance from the submission archive (`python tools/package_submission.py` → `AmanKundal_P1.zip`) was deferred at the owner's request. (Note also that `tools/package_submission.py` packages `ROOT_FILES` explicitly and excludes `report.md` and `verification/`.)
3. **Documented Scope Boundaries:**
   - Single seeded `'DEFAULT'` destination (`node_distances` defaults preexisting nodes to `100` km) rather than dynamic customer address geocoding.
   - Reservation creation uses stable `(node_id, sku_id)` greedy holding (`planHold`), deferring shipment consolidation optimization to `PAID` checkout.
   - Bounded subset search (`maxStates = 10,000`) returns a valid incumbent with `optimalityProven: false` if exhausted rather than blocking workers indefinitely.
   - `mock_provider` shares the PostgreSQL instance (isolated schema/pool) and leaves `CHECKOUT_PENDING` holds open during prolonged provider outages until a definitive outcome arrives.
   - Page 12 of [docs/design.md](file:///c:/work/Aptos_Assignment/docs/design.md) lists 5 open design-judgment confirmations for Aman Kundal prior to final submission.
