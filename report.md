# Aptos P1 — Complete Project Report, Architecture & Data Flows

**Workspace:** `c:\work\Aptos_Assignment`  
**Package:** `aptos-p1` v`1.0.0` (Backend, Node.js `>=22`, ESM) & `aptos-reviewer-ui` v`1.0.0` (Frontend, React 19 + Vite 7)  
**Git State:** Branch `main` (latest commit `5acb32a` `all phases are completed`, plus uncommitted Reviewer UI, read-only review endpoints, scenario lab, and Playwright/Compose additions in the working tree)  
**Report Date:** 2026-12-04

---

## 1. What the Full Project Is

**Aptos P1** is a complete, containerized **omnichannel inventory reservation, durable checkout, payment reconciliation, distance-aware fulfilment optimization, and interactive reviewer system**. It guarantees strict inventory conservation and cross-replica consistency across two stateless Express API replicas sharing PostgreSQL 18, backed by an independently committing payment mock service and a React Reviewer Console.

### Complete Scope Implemented
| Layer / Phase | Status | What Was Built |
| --- | --- | --- |
| **Phase 1: Core Reservations & Expiry** | Complete | Atomic multi-SKU cart reservations (`POST /reservations`), safety-stock enforcement (`available >= safety_stock`), SHA-256 request normalization & idempotency, optimistic planning with up to 5 stale-plan retries + locked shortage revalidation, and background 5-minute DB-TTL expiry (`FOR UPDATE SKIP LOCKED`). |
| **Phase 2: Durable Checkout & Recovery** | Complete | Durable checkout intent (`POST /checkout`), stateless HTTP polling (`25s` wait / `503 CHECKOUT_PENDING`), multi-state saga worker (`PAYMENT_PENDING` → `PAYMENT_UNKNOWN` / `PAID` / `REFUND_PENDING` → terminal states), PostgreSQL lease + `claim_token` fencing, independent `mock_provider` ledger (15% declines, 5% ambiguous timeouts), permanent node-failure refunds (`REFUNDED`), and `SIGKILL` crash-recovery proof. |
| **Phase 3: Fulfilment Optimization** | Complete | Node distance schema (`migrations/003_distances.sql`, `DEFAULT` destination), unlocked capacity snapshot (`available - safety_stock + own_held`), bounded branch-and-bound subset search (`optimizeAllocation`, `maxStates = 10,000`) minimizing shipment count then distance (`km`) then UTF-8 node ID, and lock-safe atomic reassignment (`available += H - T`, `reserved -= H`, `sold += T`) with stale-proposal fallback to the original hold. |
| **Phase 4: Scale, Replay & Benchmark** | Complete | Deterministic greedy baseline vs. optimizer comparison (`harness/compare.js`, `87.5%` → `12.5%` split rate on feasible fixtures) and full 5,000-shopper / 5,000-checkout acceptance harness (`harness/full-acceptance.js`) with mid-wave `SIGKILL`, 6-minute survivor-only cleanup, 500-key cross-replica replay, and SHA-256 `durableDigest` verification. |
| **MVC Refactoring & Review APIs** | Complete | Clean separation into `routes/`, `controllers/`, `views/`, `middleware/`, `errors/`, `services/`, `models/`, `workers/`, `integrations/`, and `config/`, plus read-only inspection routes (`GET /inventory`, `GET /reservations/:id`, `GET /orders/:id`), dependency-aware `/ready` check, and guarded test-only `/__demo/scenario` fixtures. |
| **Reviewer Console & E2E Stack** | Complete | React 19 + Vite 7 SPA (`ui/src/App.jsx`), zero-dependency Node static server + fixed same-origin reverse proxy (`ui/server.mjs`), Dockerfiles (`ui/Dockerfile`, `ui/Dockerfile.e2e`), Compose wiring (`compose.yaml`, `compose.ui-smoke.yaml`, `compose.ui-test.yaml`), Vitest unit suite (`4` tests), and Playwright browser E2E suites (`10` scenario tests + `1` clean-stack smoke test). |
| **Documentation & Packaging** | Complete | Two-page executive design PDF (`docs/Aptos_P1_Design.pdf` rendered from `docs/design.md` via `docs/render_design.py`), acceptance traceability matrix (`docs/acceptance-checklist.md`), historical logs (`docs/phase1-3-verification-history.md`), and submission ZIP generator (`tools/package_submission.py`). |

---

## 2. Full System Architecture Diagram

### 2.1 Container & Network Topology (`compose.yaml` & `compose.test.yaml`)

```mermaid
flowchart TB
    Browser["Browser / Reviewer / curl / Playwright / Load Harness"]

    subgraph UI["Reviewer Container (ui/server.mjs :8080 -> host :3100)"]
        Static["Static React 19 + Vite SPA (ui/dist)"]
        Proxy["Fixed Same-Origin Proxy (/api/a/*, /api/b/*)"]
        Static --> Proxy
    end

    subgraph Replicas["Stateless API Replicas (src/server.js, Node 22)"]
        subgraph API1["api1 (:3000 -> host :3001 / .env :3401)"]
            MVC1["Express MVC (routes -> controllers -> services/models -> jsonView)"]
            Exp1["Expiry Worker (1s sweep, max 50, SKIP LOCKED)"]
            Chk1["Checkout Saga Worker (2 slots, 100ms sweep, 10s lease)"]
        end
        subgraph API2["api2 (:3000 -> host :3002 / .env :3402)"]
            MVC2["Express MVC (routes -> controllers -> services/models -> jsonView)"]
            Exp2["Expiry Worker (1s sweep, max 50, SKIP LOCKED)"]
            Chk2["Checkout Saga Worker (2 slots, 100ms sweep, 10s lease)"]
        end
    end

    Payment["Payment Mock Service (harness/payment-provider.js :4000, internal only)"]
    Migrate["One-Shot Jobs: migrate (src/migrate.js) & seed (harness/seed.js)"]

    subgraph PG["PostgreSQL 18.1 (db :5432, internal only)"]
        PublicSchema["public schema: fulfilment_nodes, node_distances, destinations, skus, inventory, idempotency_records, reservations, reservation_lines, orders, shipment_lines, order_events, schema_migrations"]
        ProviderSchema["mock_provider schema: charges, charge_effects, refunds (+ test_controls, worker_gates in test DB)"]
    end

    Browser -->|"HTTP :3100"| Static
    Browser -->|"Direct HTTP :3001 / :3002"| MVC1
    Browser -->|"Direct HTTP :3001 / :3002"| MVC2
    Proxy -->|"http://api1:3000"| MVC1
    Proxy -->|"http://api2:3000"| MVC2

    MVC1 --> PublicSchema
    MVC2 --> PublicSchema
    Exp1 --> PublicSchema
    Exp2 --> PublicSchema
    Chk1 --> PublicSchema
    Chk2 --> PublicSchema
    Migrate --> PublicSchema

    Chk1 -->|"HTTP 1.5s timeout (/charges, /refunds)"| Payment
    Chk2 -->|"HTTP 1.5s timeout (/charges, /refunds)"| Payment
    MVC1 -->|"GET /ready (1s timeout)"| Payment
    MVC2 -->|"GET /ready (1s timeout)"| Payment

    Payment -->|"Independent pg.Pool & TX"| ProviderSchema
```

### 2.2 Backend MVC & Layered Code Architecture (`src/`)

```mermaid
flowchart LR
    Entry["src/server.js"] --> App["src/app.js"]
    Entry --> Workers["src/workers/"]
    App --> Routes["src/routes/"]
    App --> MW["src/middleware/error-handlers.js"]
    Routes --> Ctrl["src/controllers/"]
    Ctrl --> Views["src/views/json-view.js"]
    Ctrl --> Services["src/services/"]
    Ctrl --> Models["src/models/"]
    Services --> Models
    Services --> Errors["src/errors/"]
    Models --> DB["src/config/database.js"]
    Models --> Services
    Workers --> Models
    Workers --> Integrations["src/integrations/payment-client.js"]
```

- **Startup & Shutdown (`src/server.js`):** Initializes the shared `pg.Pool` (`max: 20`, `statement_timeout: 15000`, `idle_in_transaction_session_timeout: 20000`), assigns `REPLICA_ID` (defaults to `randomUUID()`), optionally loads `harness/worker-gate.js` when `CHECKOUT_TEST_HOOKS=1`, starts HTTP (`requestTimeout: 30000`, `headersTimeout: 10000`), starts both background workers, and drains HTTP + both workers before closing the pool on `SIGTERM`/`SIGINT`.
- **Startup Gating (`compose.yaml`):** `db` healthy → `migrate` (`001`–`003` under `pg_advisory_xact_lock(710001)`) completes + `payment` healthy → `seed` (idempotent `ON CONFLICT DO NOTHING`) completes → `api1` & `api2` healthy → `reviewer` healthy.

---

## 3. Complete Data Flows (What Happens Step by Step)

### 3.1 Flow 1: Cart Reservation (`POST /reservations`)

```mermaid
sequenceDiagram
    autonumber
    participant C as Client / UI
    participant Ctrl as reservation-controller
    participant Svc as cart-service
    participant Model as reservation-model
    participant DB as PostgreSQL (public)

    C->>Ctrl: POST /reservations (Idempotency-Key, {lines})
    Ctrl->>Svc: normalizeCart(body, key)
    Note over Svc: Validate key (1-200 nonblank), 1-100 lines,<br/>merge duplicate SKUs, sort lexicographically,<br/>compute SHA-256 fingerprint
    Ctrl->>Model: reserve(pool, cart)
    loop Up to 5 attempts (StalePlan / 40001 / 40P01)
        Model->>DB: SELECT * FROM inventory WHERE sku_id=ANY(...) ORDER BY node_id, sku_id (unlocked)
        Model->>Svc: planHold(cart.lines, rows)
        Model->>DB: BEGIN
        Model->>DB: INSERT INTO idempotency_records('reservations', key, fingerprint) ON CONFLICT DO NOTHING
        alt Conflict (Key Already Exists)
            Model->>DB: SELECT fingerprint, status, body FROM idempotency_records (waits if uncommitted)
            alt Fingerprint mismatch
                Model-->>C: 409 IDEMPOTENCY_CONFLICT
            else Same fingerprint
                Model-->>C: Replay stored status (201/409) & body
            end
        else Key Claimed
            alt plan is null (Snapshot Shortage)
                Model->>DB: SELECT * FROM inventory WHERE sku_id=ANY(...) ORDER BY node_id, sku_id FOR UPDATE
                alt Aggregate sellable >= demand
                    Model->>DB: ROLLBACK & throw StalePlan (retry)
                else Confirmed whole-cart shortage
                    Model->>DB: UPDATE idempotency_records SET status=409, body=OUT_OF_STOCK; COMMIT
                    Model-->>C: 409 OUT_OF_STOCK
                end
            else plan exists
                Model->>DB: Lock planned rows FOR UPDATE in ascending (node_id, sku_id) order
                alt Any row available - safety_stock < line.quantity
                    Model->>DB: ROLLBACK & throw StalePlan (retry)
                else Capacity verified
                    Model->>DB: INSERT reservations (HELD, expires_at = clock_timestamp() + 5 min)
                    Model->>DB: UPDATE inventory SET available -= qty, reserved += qty
                    Model->>DB: INSERT reservation_lines
                    Model->>DB: UPDATE idempotency_records SET status=201, body=...; COMMIT
                    Model-->>C: 201 {reservationId, expiresAt, lines}
                end
            end
        end
    end
    Note over Model,C: If 5 attempts exhaust -> 503 RESERVATION_BUSY (key not finalized)
```

### 3.2 Flow 2: Background Reservation Expiry (`src/workers/expiry-worker.js`)

1. Both `api1` and `api2` run `startExpiryWorker` every `1000 ms` (non-overlapping; at most `50` reservations per sweep).
2. Each expired hold is released in its **own transaction** (`releaseOneExpired`) so lock sets never accumulate across carts:
   - `SELECT id FROM reservations WHERE state='HELD' AND expires_at <= clock_timestamp() ORDER BY expires_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`
   - Reads `reservation_lines` ordered by `(node_id, sku_id)`.
   - Locks each `inventory` row `FOR UPDATE` in ascending `(node_id, sku_id)` order (same reservation → inventory lock order as checkout).
   - Executes `UPDATE inventory SET reserved = reserved - qty, available = available + qty`.
   - Marks `UPDATE reservations SET state = 'EXPIRED'`.
   - Commits. Rows in `CHECKOUT_PENDING` are **never** touched by expiry.

### 3.3 Flow 3: Durable Checkout, Payment Saga, Optimization & Crash Recovery

#### Order Saga State Machine
```mermaid
stateDiagram-v2
    [*] --> PAYMENT_PENDING: claimCheckout() claims key + locks HELD reservation (checks DB clock_timestamp)
    PAYMENT_PENDING --> PAID: Provider POST /charges/:id -> APPROVED
    PAYMENT_PENDING --> PAYMENT_DECLINED: Provider -> DECLINED (releases hold, stores 409)
    PAYMENT_PENDING --> PAYMENT_FAILED: Provider -> NO_CHARGE (releases hold, stores 409)
    PAYMENT_PENDING --> PAYMENT_UNKNOWN: Timeout / HTTP error / malformed response

    PAYMENT_UNKNOWN --> PAID: Provider GET /charges/:id -> APPROVED
    PAYMENT_UNKNOWN --> PAYMENT_DECLINED: Provider GET /charges/:id -> DECLINED (releases hold, stores 409)
    PAYMENT_UNKNOWN --> PAYMENT_FAILED: Provider GET /charges/:id -> NO_CHARGE (releases hold, stores 409)
    PAYMENT_UNKNOWN --> PAYMENT_UNKNOWN: PENDING / 404 MISSING / 503 (keeps hold, backoff 200ms-2s)

    PAID --> CONFIRMED: Locked validation OK (optimized plan or fallback to original hold) -> H/T delta + shipments + CONSUMED + 201
    PAID --> REFUND_PENDING: Held node has fulfilment_enabled=false -> persist stable refund_id
    PAID --> PAID: Transient DB error -> rollback, lease expires, retry safely

    REFUND_PENDING --> REFUNDED: Provider POST /refunds/:id -> REFUNDED (releases hold, stores 409)
    REFUND_PENDING --> REFUND_PENDING: Timeout / lost response -> retry same refund_id

    CONFIRMED --> [*]
    PAYMENT_DECLINED --> [*]
    PAYMENT_FAILED --> [*]
    REFUNDED --> [*]
```

#### Step-by-Step Execution Across Transaction & Network Boundaries
1. **Boundary 1 — HTTP Claim (`claimCheckout` in `src/models/checkout-model.js`):**
   - `normalizeCheckout` validates `Idempotency-Key` and lowercases UUID `reservationId` before SHA-256 fingerprinting.
   - Inserts `('checkout', key, fingerprint)` into `idempotency_records`. Replays return stored `status`/`body`; payload mismatches throw `409 IDEMPOTENCY_CONFLICT`.
   - Locks `reservations WHERE id=$1 FOR UPDATE`, checks `state === 'HELD'` and `expires_at > clock_timestamp()` *after* locking. Failure states (`RESERVATION_NOT_FOUND`, `RESERVATION_EXPIRED`, `RESERVATION_CLAIMED`) commit immediately as `409` in `idempotency_records`.
   - On active hold: inserts `orders` row (`PAYMENT_PENDING`, stable `charge_id`, `amount = sum(quantity) * 100` cents USD), sets `reservations.state = 'CHECKOUT_PENDING'`, logs `order_events`, and commits.
2. **Stateless HTTP Wait (`checkout` in `src/services/checkout-service.js`):**
   - Polls `idempotency_records` every `75 ms` for up to `25,000 ms` with no open DB transaction or held client. Disconnects abort cleanly via `AbortController` without cancelling the background order. Timeout returns `503 CHECKOUT_PENDING` (retryable with same key).
3. **Boundary 2 — Work Claim & External Payment (`checkout-worker.js`, `payment-client.js`, `payment-provider.js`):**
   - Each replica runs 2 concurrent worker slots every `100 ms`. `claimWork()` picks 1 due order (`due_at <= clock_timestamp()`, `lease_until IS NULL OR lease_until <= clock_timestamp()`) using `FOR UPDATE SKIP LOCKED`, writes a new `claim_token`, `claimed_by`, `lease_until = clock_timestamp() + 10s`, increments `attempts`, and **commits**.
   - `providerCall()` executes HTTP `POST /charges/:id`, `GET /charges/:id`, or `POST /refunds/:id` (`1.5s` timeout) **with zero DB connections held**.
   - The mock provider commits its decision atomically in `mock_provider` before responding (`15%` decline, `5%` `2s` delayed timeout split 50/50 `APPROVED`/`NO_CHARGE`, `80%` approve). If an API replica dies with `SIGKILL` after the provider commits (proven by `worker_gates`), the surviving replica waits for the `10s` lease to expire, reclaims the order with a new `claim_token`, resubmits the same `charge_id`, and resolves the existing provider record without double-charging.
4. **Boundary 3 — Phase 3 Optimization Snapshot (`allocation-model.js`, `allocation-service.js`):**
   - When `claim.state === 'PAID'`, the worker calls `readAllocationProposal()` outside stock locks.
   - Reads candidate inventory + `node_distances` (`DEFAULT`) + `own_held`. Usable capacity per `(node, SKU)` is `available - safety_stock + own_held`.
   - `optimizeAllocation()` seeds the incumbent with `hold`, searches node subsets `1 .. incumbent.shipmentCount` up to `10,000` states, prunes impossible branches, assigns SKUs inside each subset to nearest nodes first, and ranks by `(shipmentCount, distanceKm, sorted nodeIds)`.
5. **Boundary 4 — Fenced Terminal State & Stock Delta (`applyResult` in `src/models/checkout-model.js`):**
   - Locks in strict global order: **`idempotency_records` (`'checkout'`, key) → `orders` → `reservations` → `inventory` union sorted by UTF-8 `(node_id, sku_id)`**.
   - Verifies fencing predicate: `order.claim_token === claim.claim_token && order.state === claim.state && lease_until > clock_timestamp()`. Expired/stale workers return `false` harmlessly.
   - In `PAID`: if any held node has `fulfilment_enabled = false`, transitions to `REFUND_PENDING` with `COALESCE(refund_id, uuid)`. Otherwise validates `outcome.proposal.lines` against live locked capacities, falling back to `held` if another checkout consumed the proposed stock. Applies:
     $$\text{available} \mathrel{+}= H - T, \quad \text{reserved} \mathrel{-}= H, \quad \text{sold} \mathrel{+}= T$$
     writes `shipment_lines`, sets reservation `CONSUMED`, sets order `CONFIRMED`, saves `201` in `idempotency_records`, logs `order_events`, and commits.

### 3.4 Flow 4: Reviewer Console & Proxy Data Flow (`ui/`)

```mermaid
sequenceDiagram
    participant U as Browser (React 19 SPA)
    participant BFF as ui/server.mjs (:8080)
    participant API as Express API A or B (:3000)
    participant DB as PostgreSQL

    U->>BFF: GET / (or /assets/*)
    BFF-->>U: index.html + JS/CSS (with strict CSP & no-sniff headers)
    loop Every 12s while tab visible
        U->>BFF: GET /api/a/ready & GET /api/b/ready
        BFF->>API: GET /ready
        API->>DB: SELECT 1 FROM schema_migrations WHERE name='003_distances.sql'
        API->>Payment: GET /ready (1s)
        API-->>U: 200 {ready:true} or 503 {ready:false}
        U->>BFF: GET /api/a/inventory?limit=100&offset=0
        BFF->>API: GET /inventory?...
        API->>DB: Parameterized query (rows, total, summary, clock_timestamp)
        API-->>U: 200 JSON live stock
    end
    Note over U,API: Reserve & Checkout / API Explorer / Scenario Lab
    U->>BFF: POST /api/a/reservations (Idempotency-Key)
    BFF->>API: Forward POST /reservations (32kb cap, 30s timeout)
    API-->>U: 201 {reservationId, expiresAt, lines} (saved in sessionStorage)
    U->>BFF: POST /api/b/checkout (Idempotency-Key)
    BFF->>API: Forward POST /checkout
    API-->>U: 201 {orderId, shipments} or 409 error
    U->>BFF: GET /api/b/orders/{orderId}
    API-->>U: Persisted order state, shipments & order_events timeline
```

- **Proxy Hardening (`ui/server.mjs`):** Whitelists only `GET /ready`, `GET /inventory`, `GET /reservations/:uuid`, `GET /orders/:uuid`, `POST /reservations`, `POST /checkout`, and `GET|POST /__demo/scenario`. Enforces `32kb` body limit (`413`), query strings restricted to `/inventory` (`400`), `30s` upstream timeout (`502` on failure), and `Cache-Control: no-store`.

---

## 4. Complete API, Schema, Configuration & File Reference

### 4.1 API Endpoints

#### Express Backend (`src/routes/`)
| Method & Path | Category | Behavior / Error Codes |
| --- | --- | --- |
| `GET /ready` | Health | Checks migration `003_distances.sql` + `PAYMENT_URL/ready` (`1s` timeout). Returns `200 {"ready":true}` or `503 {"ready":false}`. |
| `POST /reservations` | Public Write | Requires `Idempotency-Key`. Returns `201 {reservationId, expiresAt, lines}` or `400 INVALID_REQUEST`, `409 OUT_OF_STOCK`, `409 IDEMPOTENCY_CONFLICT`, `503 RESERVATION_BUSY`, `503 SERVICE_UNAVAILABLE`. |
| `POST /checkout` | Public Write | Requires `Idempotency-Key` + UUID `reservationId`. Returns `201 {orderId, shipments}` or `400 INVALID_REQUEST`, `409` (`IDEMPOTENCY_CONFLICT`, `RESERVATION_NOT_FOUND`, `RESERVATION_EXPIRED`, `RESERVATION_CLAIMED`, `PAYMENT_DECLINED`, `PAYMENT_FAILED`, `REFUNDED`), `503 CHECKOUT_PENDING`, `503 SERVICE_UNAVAILABLE`. |
| `GET /inventory` | Read-Only Review | Query params: `q`, `nodeId`, `skuId` (1–100 chars), `limit` (`1..200`, default `100`), `offset` (`0..100000`, default `0`). Returns `{rows, total, limit, offset, summary, refreshedAt}` or `400 INVALID_QUERY`. |
| `GET /reservations/:id` | Read-Only Review | Returns `{id, state, createdAt, expiresAt, lines, order, refreshedAt}` or `400 INVALID_ID` / `404 RESERVATION_NOT_FOUND`. |
| `GET /orders/:id` | Read-Only Review | Returns `{id, reservationId, state, chargeId, refundId, dueAt, lastReason, createdAt, shipments, timeline, refreshedAt}` or `400 INVALID_ID` / `404 ORDER_NOT_FOUND`. |
| `GET/POST /__demo/scenario` | Guarded Test-Only | Mounted **only** when `SCENARIO_FIXTURES=1` and DB matches `^aptos_phase1_test(?:_[a-z0-9]+)?$`. Configures `mock_provider.test_controls` and per-reservation `fulfilment_enabled`. Absent in normal Compose. |

#### Payment Mock (`harness/payment-provider.js`) & UI Server (`ui/server.mjs`)
- **Payment Mock:** `GET /ready`, `POST /charges/:id`, `GET /charges/:id`, `POST /refunds/:id`, `GET /refunds/:id` (payload mismatch → `409 ID_REUSE`).
- **UI Server:** `GET /health` (`200 {ready:true}`), `GET|POST /api/a/*`, `GET|POST /api/b/*`, static SPA assets (`GET|HEAD /*`).

### 4.2 Database Schema Summary
- **`migrations/001_inventory.sql`:** `fulfilment_nodes`, `skus`, `inventory` (`sold::bigint + reserved + available = initial`, `available >= safety_stock`, nonnegative counters), `idempotency_records` (`(operation, key)` PK, `status IN (201, 409)` when finalized), `reservations` (`HELD`, `CHECKOUT_PENDING`, `EXPIRED`, `RELEASED`, `CONSUMED`, `reservations_expiry` partial index), `reservation_lines`.
- **`migrations/002_checkout.sql`:** `fulfilment_nodes.fulfilment_enabled`, `orders` (`UNIQUE(reservation_id)`, `UNIQUE(charge_id)`, `UNIQUE(refund_id)`, `CHECK ((claim_token IS NULL) = (lease_until IS NULL))`, `orders_due` partial index), `shipment_lines`, `order_events`.
- **`migrations/003_distances.sql`:** `destinations` (`'DEFAULT'`), `node_distances` (`distance_km >= 0 AND < Infinity`, `100` km backfill).
- **`harness/provider-schema.sql` & `test-controls.sql`:** `mock_provider.charges`, `mock_provider.charge_effects`, `mock_provider.refunds` (+ guarded `test_controls`, `worker_gates`).

### 4.3 Reviewer UI Pages (`ui/src/App.jsx`)
1. **Overview:** Live summary metrics (Sellable, Reserved, SKUs, Sold), top-6 inventory preview, quick action cards, and recorded Phase 4 acceptance summary (`ui/src/data/acceptance.json`).
2. **Reserve & Checkout:** Live SKU search/cart builder, replica selector (A/B), auto-generated or custom `Idempotency-Key`, live DB-deadline `Countdown`, persisted order & `order_events` timeline, retry-same-checkout button, and affected-SKU stock table.
3. **Inventory:** Server-paginated (`100`/page) stock table with debounced `q` search, grouping by SKU or Fulfilment Node, and safety-stock explanations.
4. **Scenario Lab:** 10 interactive guided scenarios (Normal Checkout, Abandoned Hold, Last-Unit Race, Safety Stock Conflict, Payment Decline, Payment Ambiguity w/ manual `Resolve` button, Definitive No-Charge, Cross-Replica Replay + Conflict, W2 Shipment Optimization, Permanent Node Failure + Refund) plus CLI copy cards for `verify:crash` and `acceptance`.
5. **API Explorer:** Direct request builder with 6 templates, path validation, `Copy curl` / `Copy JSON`, cross-replica replay with `equalJson` diff indicator, and `sessionStorage` request history (up to 40 entries).

### 4.4 Compose Stacks & Scripts
- **`compose.yaml` (`aptos-p1`):** `db` → `migrate` & `payment` → `seed` → `api1` (`${API1_PORT:-3001}:3000`) & `api2` (`${API2_PORT:-3002}:3000`) → `reviewer` (`${REVIEWER_PORT:-3100}:8080`), plus `tools`-profile `check`. *(Note: local ignored `.env` sets `API1_PORT=3401`, `API2_PORT=3402` in this workspace).*
- **`compose.test.yaml` (`aptos-p1-tests`):** `tmpfs` DB (`aptos_phase1_test`), `MOCK_TEST_CONTROLS=1`, `CHECKOUT_TEST_HOOKS=1`, `tests` (`npm run verify`), `acceptance` (`node harness/full-acceptance.js`).
- **`compose.ui-smoke.yaml`:** One-shot Playwright container (`RUN_CLEAN_STACK=1`) running `ui/e2e/clean-stack.spec.js` against ordinary `compose.yaml`.
- **`compose.ui-test.yaml`:** Enables `SCENARIO_FIXTURES=1` on `api1`/`api2`, binds `reviewer` on `127.0.0.1:3110:8080`, runs `harness/seed-review.js` (`REVIEW-W1`, `REVIEW-S7`, `REVIEW-W2`, `REVIEW-LAST-NODE`, `REVIEW-COMP-NODE`), and runs `ui/e2e/reviewer.spec.js`.

---

## 5. Verification Status & Observed Results

### 5.1 Checks Executed Directly During This Analysis (Stateless, Read-Only)
1. **Backend Stateless Unit & Comparison Tests** (`node --test test/unit.test.js test/worker.test.js test/readiness.test.js test/allocation.unit.test.js test/comparison.test.js`):
   - **11/11 passed, 0 failed** (`833 ms`).
2. **UI Helper Tests** (`cd ui && npm test` / `vitest run` on `ui/src/api.test.js`):
   - **4/4 passed, 0 failed** (`8 ms` test duration, `3.87s` runner total).
3. **Deterministic Greedy vs. Optimizer Comparison (`npm run compare`):**
   - `Feasible carts: 8; excluded infeasible: 1`
   - `greedy: split-shipment 7/8 = 0.8750; shipments 15; total distance 101 km`
   - `optimized: split-shipment 1/8 = 0.1250; shipments 9; total distance 270 km`
   - `Search state bound: 10000; budget-limited searches: 0`
4. **Syntax Verification (`node --check` on all `.js` files in `src/`, `harness/`, `test/` and `ui/server.mjs`):**
   - **All passed** (exit code `0`).

### 5.2 Full Suite Inventory & Recorded Container Verification
- **Backend Regression Suite (`harness/verify.js`):** **48 tests** total:
  - Phase 1 (`24`): `unit.test.js` (3), `worker.test.js` (1), `integration.test.js` (16), `readiness.test.js` (1), `review.test.js` (3).
  - Phase 2 (`13`): `checkout.test.js` (12), `recovery.test.js` (1 `SIGKILL` crash proof).
  - Phase 3 (`11`): `allocation.unit.test.js` (5), `allocation.integration.test.js` (5), `comparison.test.js` (1).
  - *Documented in [README.md](file:///c:/work/Aptos_Assignment/README.md) as passing **48/48** on 2026-12-04 alongside **10/10** isolated Playwright E2E tests (`ui/e2e/reviewer.spec.js`) and **1/1** ordinary Compose smoke (`ui/e2e/clean-stack.spec.js`).*
- **Recorded Phase 4 Full Acceptance Run ([verification/acceptance-results.json](file:///c:/work/Aptos_Assignment/verification/acceptance-results.json)):**
  - Executed under `seed: 41329` (note: ran with the prior `45` regressions before `test/review.test.js` added 3 tests; `harness/full-acceptance.js` now requires `tests === 48`):
    - **Initial Inventory:** `200` rows, `50` SKUs, `4` nodes (`LOAD-S1`, `LOAD-S2`, `LOAD-W1`, `LOAD-W2`), `1,200` sellable units (`1,600` initial, `400` protected).
    - **5,000-Shopper Reservation Wave (`peakConcurrency: 40`):** `426` `201:HELD`, `4,574` `409:OUT_OF_STOCK`, `8` retries (`RESERVATION_BUSY`), p50 `15 ms`, p95 `96 ms`, p99 `259 ms`; `42` holds intentionally abandoned.
    - **5,000-Call Checkout Wave (`peakConcurrency: 64`):** `384` valid-hold originals + `4,616` same-key duplicates (`0` expired/missing fixture IDs); `33` survivor / `32` killed-replica calls before kill (`4,968` / `32` total); `31` transport retries after `SIGKILL`, `0` unresolved; `3,998` confirmed, `832` declined, `170` `PAYMENT_FAILED`; p50 `18 ms`, p95 `10,112 ms`, p99 `13,329 ms`.
    - **`SIGKILL` Crash Proof:** `load-right` killed at `2026-12-04T10:02:17.515Z` after `charge_effects = 1` and `PAYMENT_PENDING`; `load-left` reclaimed lease and confirmed (`orders = 1`, `effects = 1`, `submissions = 2`, `shipped = 2`).
    - **6-Minute Cleanup & 500-Key Replay:** At `360.024s` post-kill with survivor alone: `reserved = 0`, `openOrders = 0`, invariants `PASS`. After restarting killed replica, `500` sampled keys replayed at concurrency `40` with `0` mismatches and `durableStateUnchanged = true`. Total runtime: `365s`.

---

## 6. Known Limits & Minor Notes Observed

1. **Uncommitted Working Tree Changes:** All UI files (`ui/`), read-only review routes, `demo-scenario` routes, `compose.ui-*.yaml`, and `README.md`/`harness` updates are uncommitted on top of `5acb32a`.
2. **Acceptance Re-Run & Packaging Status:** As noted in [README.md](file:///c:/work/Aptos_Assignment/README.md) and [docs/acceptance-checklist.md](file:///c:/work/Aptos_Assignment/docs/acceptance-checklist.md), the 5,000-call Phase 4 acceptance workload was recorded prior to the UI additions (when regressions were 45 instead of 48), and submission ZIP extraction/verification via `tools/package_submission.py` (`AmanKundal_P1.zip`) remains deferred at the owner's request (`tools/package_submission.py` also excludes `report.md` and `verification/`).
3. **Minor Doc Lag in `docs/design.md`:** Line 46 of [docs/design.md](file:///c:/work/Aptos_Assignment/docs/design.md) still includes a stale trailing clause (*"shipment search and larger-scale acceptance remain deferred beyond this project scope"*) even though the rest of the same page documents both the Phase 3 bounded shipment optimizer and the Phase 4 5,000-call acceptance results.
4. **Architectural Scope Boundaries:** Fixed `DEFAULT` destination (`100` km backfill for preexisting nodes), reservation-time greedy hold with post-payment shipment optimization, `10,000`-state search budget cap (`optimalityProven: false` if exceeded), shared PostgreSQL server for `mock_provider` (independent pool/schema/transactions), and intentional hold retention during prolonged provider outages.
