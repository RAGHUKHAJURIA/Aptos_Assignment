# Aptos P1 acceptance map

This map ties the required behavior to the code and a reproducible check. `docker compose -p aptos-p1-accept -f compose.test.yaml run --build --rm acceptance` requires all 45 regression tests before the load scenario. A failed assertion, skipped check, or missing dependency gives a nonzero exit.

| Requirement | Implementation | Check |
| --- | --- | --- |
| Complete five-minute atomic hold and automatic expiry | `src/models/reservation-model.js`, `src/workers/expiry-worker.js`, migrations 001 | `test/integration.test.js`; full acceptance asserts zero reserved six minutes after kill without changing deadlines |
| Cross-replica no oversell, safety stock, canonical row locks | Reservation and checkout models, inventory CHECK constraints | Last-unit and stale-plan regression tests; full-run `harness/invariants.js` snapshot |
| Checkout confirmation, decline release, refund compensation | `src/models/checkout-model.js`, `src/workers/checkout-worker.js` | `test/checkout.test.js`, `test/allocation.integration.test.js`, full-run provider/state invariants |
| 15% declines, 5% ambiguous timeouts, stable charge/refund IDs | `harness/payment-provider.js`, provider schema | Payment regressions; full-run outcome counts and forced charge/no-charge reconciliation |
| Durable idempotency and changed-payload conflict | `idempotency_records`, reservation and checkout models | In-flight and conflict regressions; 500 seeded replays with full status/body and durable-state digest |
| Shipment-count, distance, ID priority and bounded search | `src/services/allocation-service.js`, migration 003 | Unit/exhaustive tests, contested-stock integration, `node harness/compare.js` |
| Provider-commit crash recovery across replicas | Leased `orders` work, stable charge ID, claim token | `test/recovery.test.js` and the full-run gated SIGKILL, persisted proof, survivor confirmation |
| 5,000 checkout calls, 50 SKUs, 1,200 sellable units, six-minute cleanup | `harness/full-acceptance.js` on an owned test database | Full acceptance report in `verification/acceptance-results.json`; nonzero exit on count, replay, recovery, cleanup, or invariant failure |
| Reviewer Compose startup, no external credentials | `compose.yaml`, `compose.test.yaml`, Dockerfile and npm lock | Clean-project startup, readiness, seed, and invariant check passed |
| Submission ZIP extraction | `tools/package_submission.py`, design PDF, source tree | Deferred at the owner's latest request; extraction and full acceptance from an archive remain unverified |

The full runner records initial stock for every node and SKU, all generated requests and terminal bodies, peak admission concurrency, replica counts, latency percentiles, retry counts, and any actionable mismatch. It keeps generated results in ignored `verification/` and never resets demo stock.
