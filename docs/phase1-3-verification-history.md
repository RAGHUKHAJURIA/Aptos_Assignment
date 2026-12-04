# Historical Phase 1–3 verification notes


Phase 3 verification used Docker Desktop with a separate disposable test project. The Phase 1/2 baseline passed **33/33** before Phase 3 edits. The Phase 3-only container run passed **11/11** after correcting a test expectation for the documented nearest-node quantity rule. The combined command `docker compose -p aptos-phase3-tests -f compose.test.yaml run --build --rm tests` passed **44/44**, including the real provider-commit/SIGKILL recovery test, and the invariant checker passed. `node harness/compare.js` measured greedy **7/8 = 0.8750** split carts versus optimized **1/8 = 0.1250**; total shipments were 15 versus 9 and total distance 101 km versus 270 km. There were zero budget-limited searches and one infeasible fixture excluded from both rates.

A clean `aptos-phase3-clean` Compose project started with host ports 3101/3102 while the earlier demo project stayed untouched. Both readiness endpoints returned `ready: true`; PostgreSQL, payment, and both APIs were healthy. Demo seeding and `docker compose run --rm check` succeeded. A normal mock payment declined one smoke checkout and replayed the same terminal error. A second checkout approved: its hold spanned NODE-A and NODE-B, while the committed shipment used NODE-B alone for SKU-A and SKU-B; replay through the other replica returned the same order ID and shipment body. The normal mock intentionally has a decline rate, so a demo checkout is not guaranteed to approve.

After verification, the existing `aptos-phase2-demo` containers were rebuilt with Phase 3 code and migration 003 while retaining their database volume. Both APIs are healthy on localhost ports 3001 and 3002, and `docker compose -p aptos-phase2-demo run --rm check` passed. The disposable Phase 3 clean and test projects were removed with their own data. In this workspace, use `docker compose -p aptos-phase2-demo -f compose.yaml up --build -d` to refresh the already-running demo; a new default Compose project needs ports 3001/3002 free.

The available environment was Windows with Node 22.18.0, PostgreSQL 18.0, Docker Desktop Engine 29.9.3, and Compose 5.7.1. The `docker` executable was installed under the user's Docker Desktop directory, which the original tool session had not inherited in PATH. Adding that directory for each command allowed Docker verification. The existing npm lockfile and dependencies were retained.

- Before Phase 2 edits: `npm run verify` on the existing Phase 1 test database passed **20/20** with all original invariants holding.
- `npm ci --ignore-scripts --offline=true`: installed the retained lockfile successfully; audit reported zero vulnerabilities. All JavaScript files passed `node --check`. Demo `npm run seed` and standalone `npm run check` also passed against the upgraded schema.
- Feature runs: checkout approval/decline plus regressions passed 22 tests; expanded checkout plus regressions passed 31 tests. `npm run verify:phase2` passed **13/13**, including a separately owned two-replica crash database.
- Final combined run before the container check: `npm run verify` against a newly created `aptos_phase1_test_p2clean` database applied migrations 001 and 002 and passed **33/33**, with zero failures and all Phase 1/2 invariants holding. It used two independent API processes, a separate durable provider process, and real PostgreSQL.
- Docker integration run: `docker compose -p aptos-phase2-tests -f compose.test.yaml run --build --rm tests` built the official Node 22.22 and PostgreSQL 18.1 images, started the isolated database, migration job, payment service, and two healthy APIs, then passed **33/33** tests inside the test container. After the MVC file reorganization, the same command rebuilt the application image and again passed **33/33** tests, including the synchronized crash test. Its proof showed two submissions of one charge ID, one charge effect, one confirmed order, one sold unit, and zero reserved units. `docker compose -p aptos-phase2-tests -f compose.test.yaml down --volumes` removed the isolated test stack and its temporary data.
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

Docker startup, migration gating, payment health gating, both mapped readiness endpoints, and the earlier containerized regression suite were runtime-verified. The Phase 1–3 notes above predate the full acceptance run. This working tree has Git metadata and a configured `origin`; the historical statement that it lacked Git metadata was inaccurate.
