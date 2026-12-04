# Aptos P1: start, test, results

[Full project structure, API routes, Postman and curl examples](docs/PROJECT_GUIDE.md) · [Shared Postman collection](<https://raghukhajuria-2a1d3542-7774639.postman.co/workspace/Raghu-'s-Workspace~ce541091-950a-4107-8e43-4789b1f6427a/collection/47748803-0f7cc45d-cbc5-4e5b-bc4b-eba4e4f6031f?action=share&creator=47748803>)

## Start

Prerequisite: Docker Desktop or another Docker Compose-compatible runtime. From the **repository root**:

```sh
docker compose up --build
```

Wait until the services are healthy. The UI, database, migrations, payment mock, demo seed, and **both API replicas** start together. No host Node.js, PostgreSQL, or external payment account is required.

| Service | Address |
| --- | --- |
| React reviewer UI | <http://localhost:3100> |
| API replica A | <http://localhost:3401/ready> |
| API replica B | <http://localhost:3402/ready> |

Use <http://localhost:3401/inventory> or <http://localhost:3402/inventory> to view stock directly. `docker compose down` stops the stack and keeps its data. The ordinary demo seed is repeat-safe and does not reset stock.

## Tests

Run from the **repository root**. The test Compose projects use isolated temporary PostgreSQL data and do not change the ordinary demo database. Run the live invariant check while the ordinary stack is up:

```sh
docker compose run --rm check
```

Run the regression suite, then remove only its disposable test project:

```sh
docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests
docker compose -p aptos-p1-tests -f compose.test.yaml down --volumes
```

Run the **full acceptance harness**. It includes regressions, 5,000 checkout HTTP calls, a replica SIGKILL, 500 replays, six-minute cleanup, inventory checks, and allocation comparison:

```sh
docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance
```

Read its saved result in PowerShell:

```powershell
$r = Get-Content .\verification\acceptance-results.json -Raw | ConvertFrom-Json
$r.regressions, $r.reservations, $r.checkout, $r.replay, $r.crash, $r.cleanup, $r.benchmark, $r.final | Format-List
```

Or on Linux/macOS:

```sh
cat verification/acceptance-results.json
```

After inspecting the report, remove only the disposable acceptance project:

```sh
docker compose -p aptos-p1-accept -f compose.test.yaml down --volumes
```

| Additional check | Command |
| --- | --- |
| Deterministic crash recovery | `docker compose -p aptos-p1-tests -f compose.test.yaml run --build --rm tests npm run verify:crash` |
| Allocation versus greedy | `docker run --rm -v "${PWD}:/app" -w /app node:22.22.0-bookworm-slim node harness/compare.js` |
| Isolated browser tests | `docker compose -p aptos-p1-ui-tests -f compose.test.yaml -f compose.ui-test.yaml run --build --rm playwright` |
| UI unit tests (host Node.js optional) | `cd ui; npm test` in PowerShell, or `cd ui && npm test` in Bash |

For the browser test project, clean up with `docker compose -p aptos-p1-ui-tests -f compose.test.yaml -f compose.ui-test.yaml down --volumes`. The [project guide](docs/PROJECT_GUIDE.md) has every route and its Postman, Bash, and PowerShell request.

## Results After Running the Acceptance Harness

Latest saved acceptance report: **2026-12-04**, seed **41329**, [`verification/acceptance-results.json`](verification/acceptance-results.json). These are **5,000 total checkout HTTP calls**, with a **measured peak of 64 concurrent calls**.

| Check | Measured result | Status |
| --- | --- | --- |
| Current regression tests | **49 passed**, 0 failed, 0 skipped; TAP duration **43.344 s** (this run) | Pass |
| Current browser tests | **11 passed**, 0 failed; **20.3 s** (this run) | Pass |
| Current UI unit tests | **5 passed**, 0 failed; **1.68 s** (this run) | Pass |
| Saved acceptance regressions | **48 passed**, 0 failed, 0 skipped in the 2026-12-04 acceptance report | Pass |
| Initial inventory | **50 SKUs**, 200 node/SKU rows, **1,200 sellable units** | Pass |
| Reservations | **5,000 requests**; 416 held, 4,584 out of stock; peak concurrency 40 | Pass |
| Checkout | **5,000 HTTP calls**; 375 unique operations, 4,625 same-key duplicates; peak concurrency **64** | Pass |
| Unique checkout outcomes | 310 confirmed, 59 declined, 6 payment failed, **0 unresolved** | Pass |
| Inventory and allocation | Conservation, safety stock, and committed shipment checks: **PASS**; zero oversell violations | Pass |
| Idempotency replay | **500 keys**, 0 mismatches, durable state unchanged | Pass |
| Replica SIGKILL recovery | 1 recovered order and 1 payment effect despite 2 same-ID payment submissions | Pass |
| Cleanup at **360.01 s** after kill | **0 reserved units**, 0 open orders; final invariants PASS | Pass |
| Allocation benchmark | 8 feasible carts, 1 excluded; greedy **7/8 = 87.5%** split, optimized **1/8 = 12.5%** split; 0 budget-limited plans | Pass |

| Measured time and latency | Result |
| --- | ---: |
| Reservation window | **2.761 s** for 5,000 requests; p50 **11 ms**, p95 **79 ms**, p99 **146 ms**; about **1,810.9 requests/s** |
| Checkout window | **51.656 s** for 5,000 HTTP calls; p50 **15 ms**, p95 **7,890 ms**, p99 **10,331 ms**; about **96.8 calls/s** |
| Acceptance workload through final checks | **366 s** including the six-minute cleanup wait; startup and regression setup occur before this timer |

The full acceptance command above reproduces these checks; a new run writes its own measured result to `verification/acceptance-results.json`.
