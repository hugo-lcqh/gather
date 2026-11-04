# Gather 2.0 — Final QA / Acceptance Report

- **Task:** V2-15
- **Date:** 2026-11-04
- **Verdict:** **NOT ACCEPTED / release gate red**. QA execution is complete, but there is one reproducible High sender defect and one independent existing Docker test/fixture mismatch.
- **Reference:** supplied Gather 2.0 spec, sections 8–9 and V2-15; base HEAD `18955f2bba5036985b6020a0a2edeb9010b77d0a`, plus the pre-existing dirty implementation working tree.
- **QA-owned changes only:** `tests/e2e/v2.spec.ts`, this report. No product code, baseline tests, dependency, configuration, commit, or deployment changes.

## 1. Method and boundaries

Reviewed `git status`, `git diff --stat`, implementation diffs for contracts, composition, auth/admission, API, scheduler and view extraction; read the added dashboard, telemetry, metrics, Drive monitor and relevant test sources. Docker/docs changes already existed before this task and were not reverted or edited.

The new suite adds **13 Chromium headless scenarios** using the installed Playwright setup. It exercises the built `dist/web` React UI against real local HTTP middleware, AuthService, migrated in-memory SQLite, UploadService, dashboard queries, telemetry and DriveStatusCache. Every test has an isolated DB/server. Google adapter calls and browser media PUT/query responses are synthetic; no live credentials or real user media are used. A denied-folder mock and explicit CORS-exposed `Range` fixture exercise permission/error and multi-chunk paths, but do **not** certify Google browser CORS in production.

Deferred requests prove occupancy/ordering rather than sleeping for timing guesses. Browser clocks and injected server clocks exercise telemetry freshness, polling, idle expiry and retry deadlines. The reporter-to-monitor case advances the sender by 2s and the admin by 2s and observes live metadata inside that modeled budget; this is **not** a measured real-network latency or throughput benchmark. The weighted case confirms actual 8 MiB/1 MiB sequential chunk ranges for a 9 MiB file. The largest browser queue is 200 synthetic one-byte files; size/safe-integer extremes are covered in unit tests, not by allocating multi-GiB buffers.

## 2. Executed release gates (latest results)

Commands were run **separately**, continuing after failures so every required gate has an actual result. Production build preceded browser runs.

| Command | Actual result | Evidence |
|---|---|---|
| `npm run typecheck` | PASS | `tsc --project tsconfig.json --noEmit`, exit 0 after final test edit |
| `npm run lint` | PASS | `oxlint --deny-warnings .`, exit 0 after final test edit |
| `npm test` | **FAIL** | 30 files: 28 passed, 1 failed, 1 skipped; **619 passed, 1 failed, 3 skipped / 623 tests**. Failure is `tests/docker-runtime.test.ts:201` (QA-02). |
| `npm run build` | PASS | Vite production web build and esbuild server bundle, exit 0; browser runs use built assets |
| `npm run test:e2e` | **FAIL** | **17 passed, 1 failed / 18 tests** in latest run; baseline 5/5 pass, new V2 12/13 pass. Only failure: long allocation rate deadline (QA-01). |

The three skipped tests are in the opt-in Docker image suite (`RUN_DOCKER_TESTS !== '1'`); they are not reported as passes. Live Vitest project is not enabled by the default configuration and was not run.

### Additional executed isolation checks

| Command | Result |
|---|---|
| `npm test -- --project unit tests/contracts.test.ts tests/db.test.ts tests/auth.test.ts tests/uploads.test.ts tests/upload-telemetry.test.ts tests/dashboard-store.test.ts tests/admin-dashboard.test.ts tests/drive-status.test.ts tests/app.test.ts tests/deployment.test.ts tests/api-v2.test.ts tests/upload-machine.test.ts tests/batch-metrics.test.ts tests/upload-telemetry-client.test.ts` | **309 passed / 14 files** |
| `npm test -- --project ui tests/admin-v2.test.tsx tests/sender-v2.test.tsx tests/ui.test.tsx` | **37 passed / 3 files** |
| `npm run test:e2e -- tests/e2e/v2.spec.ts --grep 'AC-A1/A2\|AC-S1/S2\|AC-A3/SEC1\|AC-A4/UX1'` | **4 passed** after correcting fixture/selector issues |
| `npm run test:e2e -- tests/e2e/v2.spec.ts --grep 'AC-S2: 1 MiB'` | **1 passed** after exposing synthetic Drive `Range` header |

Diagnostic runs also executed `npm run test:e2e -- tests/e2e/v2.spec.ts` twice (initially 1 passed/10 failed, then 6 passed/5 failed) and `npm run test:e2e -- tests/e2e/v2.spec.ts --grep 'AC-S2: 1 MiB\|AC-A3: real browser'` (1 passed/1 failed). Those failures included QA fixture mistakes, not additional product findings: missing `uploadType=resumable`, missing seeded Drive ID, exact label/text selectors, mismatched injected read-model clock, CORS-hidden mock `Range`, and expecting four verifying reservations while the client-failed file still correctly held one of the sender's four server reservations. These were corrected only in the new test file. Final full-suite results above supersede diagnostic counts; QA-01 remains an ordinary failing test, not skipped or marked expected-failure.

## 3. Acceptance matrix

“PASS (mocked)” means the assertions ran successfully in the local synthetic environment; it does not imply a live Google pilot or exhaustive manual accessibility audit.

| Criterion | Coverage / assertions executed | Result |
|---|---|---|
| **AC-A1** | New full-DB E2E seeds 104 completed records, active/failed records, 101 distinct session records plus legacy and another share. Asserts global totals/per-kind, share filter, inclusive `from` / exclusive `to`, completed bytes, current counts unaffected by dates. `dashboard-store.test.ts` covers overflow/empty and complete SQL totals. | PASS (mocked) |
| **AC-A2** | Same-name independent session keys, explicit legacy warning, uploader page 2, history page 2, totals unchanged by pages, filter resets both cursors. Unit tests additionally cover NFC/trim legacy grouping, member grouping/name variants and cursor binding. | PASS (mocked) |
| **AC-A3** | Actual reporter + 2s admin poll inside modeled 5s budget; separate authenticated browser POST cannot change authoritative offset/completion, observed 100 caps at 99, wrong sender returns 404, missing vs >10s stale, active row leaves on verified completion and history shows 100. UI tests cover hidden/nonoverlap/late responses; reporter/store tests cover seq/rate/TTL. | PASS (modeled clocks, not real latency) |
| **AC-A4** | Default scope is not labeled all shares; selected forbidden share returns permission_error while DB analytics remain readable. Cache tests cover unknown/fresh/stale/error categories/deduplication/concurrency/capacity; app tests verify injected cache and maintenance behavior. | PASS (mocked) |
| **AC-S1** | Six deferred files start exactly three media pipelines; selector reduction does not abort them, raising to four starts one more; isolated HTTP400 and later retry preserve six logical IDs. Separate 1/2/4 selection, pause/resume/cancel and lost final response probe; 9MiB sequential chunks. Unit scheduler tests cover one worker per file and pending preparation/backoff/verification. **Long rate deadline violates scheduler requirement.** | **FAIL — QA-01** |
| **AC-S2** | 1MiB verified + 9MiB held = 10%, after 8MiB acknowledgment = 90%, verification pending = 99%, then 100. Empty/no NaN, mixed failure/cancel/clear/hidden rows, queue limits. `batch-metrics.test.ts` and sender UI tests cover monotonic fake-clock speed/ETA, stalled speed, rollback/no retransmit double count, all count states. | PASS (mocked/fake clock) |
| **AC-S3** | 50 browser files complete through four slots with telemetry network failure and zero final reservations; no legacy 20-request cap. DB/upload tests cover replay-before-quota, sender4/share8/global16, transaction rollback and allocation-only quota. **40-minute Retry-After is retried at 60s.** | **FAIL — QA-01** |
| **AC-C1** | Migration tests preserve real v1 fixtures/IDs/ciphertext/reservations, rollback partial failure, reopen/idempotence and future-version rejection. PIN/public picker/drag-drop baseline and V2 paths pass. No dependency changes. WAL backup/restore and incompatible-schema rollback instructions reviewed in `docs/operations.md` sections 6–7; no operator restore drill performed. | Automated migration/compatibility PASS; operational drill NOT RUN |
| **AC-SEC1** | Existing auth/security/boundary/reconcile suites ran under `npm test`; v2 unit isolation includes strict contracts, CSRF/origin, sender ownership/PIN/replay/capability allowlists. New browser cases verify cross-role 401, same-name sender spoof 404, escaped script text, no false client-completed state, cancel warning and pending cancellation. | PASS for executed tests; independent V2-16 review not claimed |
| **AC-UX1** | Browser loading/empty/error/stale/manual retry; real server idle expiry stops every dashboard stream; keyboard focus; 360px no viewport overflow; light/dark, reduced-motion and forced-colors media environments; accessible progress attributes/live region, table-region pagination. Component suite tests live-region throttle and poll lifecycle. | PASS for assertions; full manual screen-reader/visual audit NOT RUN |

## 4. Findings / reproduction

### QA-01 — High — allocation rate-limit deadline truncated to 60 seconds

- **Owner:** V2-10 / sender scheduler (`web/upload-machine.ts`), coordinated with V2-09 API deadline contract.
- **Spec:** section 6 “Admission/rate”, AC-S1/AC-S3; scenario 36. Rate delays above 60s must preserve the deadline and put the entry in a visible paused/rate-limited state, not consume eight futile retries.
- **Automated reproduction:** after a build, run `npm run test:e2e -- tests/e2e/v2.spec.ts --grep 'long allocation rate deadline'` (this focused command is a suggested reproducer; the same test was actually run in both full E2E gates).
- **Test setup:** intercept the metadata create endpoint with HTTP429, `Retry-After: 2400`, safe `RATE_LIMITED` envelope and `retryAfterMs: 2400000`; enqueue one valid file, then advance Playwright time 60,001ms.
- **Expected:** visibly paused/rate-limited with next eligible time; exactly one create attempt before the 40-minute deadline.
- **Observed in final run:** row is `Đang kết nối lại · 0%`, not `Đã tạm dừng`; create count is **2**, not 1, after 60,001ms. Both assertions fail. ApiClient preserves the delay, but `retryDelay()` caps it with `Math.min(60_000, ...)`; the scheduler has no long-rate pause branch.
- **Impact:** repeated requests before the authenticated sender/share quota window ends; a valid queued batch can exhaust retries and fail while waiting for an hour quota window. This is a release blocker, not a throughput issue.
- **Evidence:** `tests/e2e/v2.spec.ts` test `AC-S1/S3 regression: long allocation rate deadline pauses rather than retrying after 60 seconds`; final full E2E exit 1.
- **Artifacts generated by Playwright (ignored, not QA source changes):** `test-results/v2-AC-S1-S3-regression-lon-6081d-n-retrying-after-60-seconds-chromium/error-context.md`, `trace.zip`, `test-failed-1.png`, `video.webm` in that directory. Artifacts contain synthetic data only.
- **Required next step:** owning worker preserves absolute rate deadline, adds deadline/status semantics and targeted scheduler tests; then rerun this unchanged acceptance test and all gates. QA did not modify product code or weaken the failing expectation.

### QA-02 — Medium — full unit gate fails on pre-existing Docker Compose syntax expectation

- **Owner:** existing Docker packaging/test task, outside V2-15 file ownership.
- **Reproduction:** `npm test` (executed twice; same failure).
- **Observed:** `tests/docker-runtime.test.ts:201`, `mounts private configuration read-only and data persistently without secret interpolation`, expects literal `source: ./data`; `docker-compose.yml` currently uses short syntax `- ./data:/app/data` and `- ./.env:/app/.env:ro`.
- **Expected:** packaging contract and actual Compose fixture agree and the complete unit gate passes.
- **Scope of evidence:** a **test/config mismatch**, not proof of secret exposure or lost persistence. The first literal assertion fails before later checks; this report does not claim all mount-safety requirements are satisfied.
- **Required next step:** Docker owner decides whether long-form mount policy is required or the test must accept equivalent safe syntax, validates the remaining assertions, and reruns the complete suite. No change made by QA to either file.

## 5. Scenario / High-risk traceability

All **12** scenario dimensions from the supplied spec apply; none skipped. Compliance here is secret/PII safety and retention, business logic is allocation/admission rather than payments. The table reuses all 36 approved scenarios instead of inventing unapproved requirements. A mapped automated test is evidence only at its test boundary; operator/live exclusions are explicit.

| # | Dimension | Severity | Scenario / expected outcome | Executed evidence / limitation |
|---|---|---|---|---|
| 1 | User Types | High | Equal names, different unlocks remain distinct | Full-DB identity E2E; auth/dashboard-store unit tests PASS |
| 2 | User Types | High | PIN-less and PIN shares both use authenticated sessions | Baseline E2E and new PIN/duplicate E2E PASS |
| 3 | User Types | High | Expired admin stops private polls | New idle-deadline E2E + admin UI 401 test PASS |
| 4 | Input Extremes | Medium | Empty, 51 files, >200 retained reject safely/atomically | New invalid-selection/bound E2E, scheduler/metrics tests PASS |
| 5 | Input Extremes | High | NaN/fraction/bytes>size/unknown key do not mutate | Contracts/telemetry/DB tests PASS |
| 6 | Input Extremes | Critical | Unicode/XSS/cursor injection rejected or escaped | New PIN/escaped-script UI, strict contracts/cursor/security tests PASS |
| 7 | Timing | Critical | Lost create response/replay gives one logical allocation | Scheduler lost-create tests, uploads replay/quota tests PASS |
| 8 | Timing | Critical | Complete/cancel/reconcile race respects CAS/no deletion | Reconcile/DB/scheduler tests; browser pending-cancel PASS |
| 9 | Timing | High | Out-of-order seq ignored; retry rollback observed-only | Telemetry store/client and batch metrics tests PASS |
| 10 | Scale | High | >100 records/multiple pages still use global totals | New DB>100 + both pagers E2E; read-model tests PASS |
| 11 | Scale | High | Caps global16/sender4/share8 are atomic | DB multi-connection/upload tests PASS; six-file E2E observes reservation semantics |
| 12 | Scale | Medium | Telemetry/cache full stays bounded and nonblocking | Store/cache bounds tests; browser 50-file telemetry outage PASS |
| 13 | State Transitions | High | Immediate pause/resume cannot duplicate worker | Scheduler deferred tests; browser control E2E PASS |
| 14 | State Transitions | High | Restart loses sessions/observations, no reload-resume promise | Auth/Drive cache restart and store initialization tests PASS; real process restart mid-transfer not run |
| 15 | State Transitions | High | Transferred but unverified is never successful/100 | Deferred verification E2E, weighted 99% gate, scheduler/UI tests PASS |
| 16 | Environment | Medium | Mobile/offline/concurrency1 remains bounded/no NaN | 360px, lost-network response, single-slot, metrics tests PASS |
| 17 | Environment | Medium | Hidden timers slow; stale is not server failure | Admin fake-timer UI tests and observed stale E2E PASS |
| 18 | Environment | Medium | Keyboard/themes/forced colors/360px/live region | Browser media/focus/overflow and component throttle tests PASS; no screen-reader manual audit |
| 19 | Error Cascades | High | Drive quota/auth/timeout categories; DB still readable | Drive cache/API tests; browser forbidden folder PASS; upstream errors mocked |
| 20 | Error Cascades | Medium | Telemetry outage cannot fail transfer | New 50-file E2E plus reporter/machine tests PASS |
| 21 | Error Cascades | Critical | Migration error atomic rollback | Real SQLite injected mid-migration failure tests PASS; actual disk-full deployment not induced |
| 22 | Authorization | Critical | Other sender/share cannot spoof telemetry | New separate-browser 404 E2E; telemetry share/sender tests PASS |
| 23 | Authorization | Critical | Origin/CSRF/PIN rotation/expiry enforced | Auth/security/telemetry tests PASS; real idle-expiry browser case PASS |
| 24 | Authorization | Critical | New session cannot replay old key capability | DB/upload ownership/replay tests PASS |
| 25 | Data Integrity | High | V1 rows preserve IDs/cipher/reservation, legacy labels | Migration tests + browser legacy warning PASS |
| 26 | Data Integrity | High | Repeated complete counts once/releases once | Upload/DB idempotent completion tests PASS |
| 27 | Data Integrity | Critical | Client 100% cannot mutate verified completion | New browser POST + admin99 assertion and DB invariants PASS |
| 28 | Integration | High | Default connected cannot imply share permissions | Drive cache test + scoped forbidden-folder browser PASS |
| 29 | Integration | High | Lost final response probes/verifies original ID | New timeout-abort browser test: 1 PUT, 1 probe, 1 allocation PASS |
| 30 | Integration | Medium | Browser data-plane failure differs from backend probe | Transport error/CSP tests and mocked browser paths PASS; live Google CORS remains untested |
| 31 | Compliance | Critical | No capability/token/raw upstream in snapshots/logs | Allowlist/contract/security audit tests PASS; no live log soak |
| 32 | Compliance | Medium | TTL cleanup and restart ephemeral | Telemetry TTL/bounded map/cache restart tests PASS; no retention-policy change |
| 33 | Compliance | Medium | Legacy name is not verified unique person | Browser exact legacy warning and read-model grouping tests PASS |
| 34 | Business Logic | High | Batch50 not blocked by old 20/hour issue limit | New actual 50-file browser batch and allocation-wave tests PASS |
| 35 | Business Logic | High | Fail/cancel/paused counts/clear never fake success | Browser mixed failure/retry/cancel/clear plus batch/UI tests PASS |
| 36 | Business Logic | High | 40-minute rate deadline not retried every60s | **FAIL QA-01**; capacity caps and API deadline unit tests PASS but do not cover scheduler gap |

Approved scenario inventory: **Critical 9, High 18, Medium 9, Low 0 = 36** across 12 dimensions. This is a coverage/severity inventory, not a count of defects. No new Critical failure was observed in these executed tests; this is not a substitute for the independent V2-16 security gate.

## 6. Residual verification / release decision

1. **Do not accept V2 while QA-01 is unresolved.** Delegate the product fix to the scheduler owner; retain the regression test unchanged unless the spec itself is explicitly revised.
2. Resolve QA-02 with the Docker owner before claiming the mandatory `npm test` gate green. Do not exclude this test just to report success.
3. Rerun typecheck, lint, full tests, build, full E2E after integrated fixes. These results describe the inspected dirty working tree, not an immutable release artifact.
4. Google OAuth/browser PUT/CORS/redirect/quota behavior, live throughput and live ≤5s observation require an approved synthetic-folder pilot. None was attempted; no performance figures are claimed.
5. No Firefox/WebKit project exists in current config; only installed Chromium was run. Forced-colors/reduced-motion and dark/light assertions check rendered access/overflow, not pixel-perfect comparison or WCAG certification. Full screen-reader/manual usability and real persistent-host restart/backup restore drills remain operator follow-up.
6. Rollout remains single-instance with WAL-safe backup, preserved keys/instance ID, web/server deployed together and explicit restart logout. For schema2→old-binary rollback restore the pre-migration backup to a new location first; do not run the old binary on v2 DB or delete Drive files to reconcile post-backup differences.
