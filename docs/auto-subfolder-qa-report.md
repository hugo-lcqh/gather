# Q1 — Auto-subfolder QA report

## Verdict and scope

**PARTIAL: mocked feature coverage passes; the requested aggregate E2E gate is not green.** The new auto-subfolder suite passed twice (14/14 each run). The combined run passed 31/32, with one legacy Admin test using the previous always-visible manual-folder form. **Live gate not run. Do not automatically roll out based on this report.**

- Task: `Q1`; execution date: 2026-11-04.
- Authority: `~/.cache/company-runs/gdrive-team-uploader-auto-subfolder/spec.md`, especially sections 4–10.
- Reviewed implementation changes with `git status --short`, `git diff --stat`, and scoped `git diff` commands; read new service/store/schema files and relevant existing tests. The worktree already contained implementation changes from other tasks.
- Authored only `tests/e2e/auto-subfolder.spec.ts` and this report. No product code, existing test, configuration, dependency, or secret file was edited. No commit/push, dependency installation, live Google call, or Docker opt-in was performed.
- Repo build/test commands created their normal ignored `dist/` and `test-results/` artifacts. New SQLite fixtures are under Playwright's per-test output directory inside this repo, not production data paths.

## Test boundary and strength of evidence

The new suite uses the **built React UI, browser ApiClient, actual HTTP middleware/auth/CSRF, SQLite migrations, ShareCreationStore, ShareCreationService, UploadService, and GoogleDriveAdapter**. A stateful fake replaces only the adapter's Google HTTP transport; Playwright fulfills browser-to-Google media requests. It does not fulfill successful create-share API responses as a shortcut.

At the actual folder POST boundary the fake asserts that the child ID/parent are already persisted in a pending creation record and SQLite is not in a transaction. It verifies folder MIME, fixed ID, configured parent, request/instance markers, and exact metadata endpoint. Unexpected endpoints (including name-search or permission APIs) fail the fixture. Child GETs exercise the real adapter's verification logic; a deliberately wrong parent is rejected. Upload metadata is inspected at the real adapter's resumable initiation POST, and completion executes actual backend verification against fake Google metadata.

**Limitations:** fake Google accepts preallocated IDs by construction. A passing mock does not prove Google accepts fixed-ID folder creation, OAuth consent/access, inherited permissions, browser CORS/308/Range, real network timeout timing, or successful live uploads. Restart cases close/reopen the on-disk DB and reconstruct auth/services/adapter/router; they do not kill an OS process. Lease deadlines use an injected clock. Lost responses are injected failures, not a measured 20-second timeout. Browser coverage is headless Chromium only.

New-suite traces/video/screenshots are explicitly disabled so deliberate PIN/capability scenarios are not retained in diagnostic recordings. Fixtures use synthetic credentials and PINs only; production `.env` was not read. Existing suites retain their configured diagnostic behavior.

## Actual commands and outcomes

Commands were run separately from the repo root, in the order below. These are observed results, not proposed commands.

| Command | Result | Observed evidence |
|---|---|---|
| `npm test` | PASS | Vitest: 37 files passed; 891 tests passed, 3 skipped, 894 total; 7.20s. Includes contracts, folder adapter, store/service/API/client/UI, DB, upload/dashboard/security and deployment suites. |
| `npm run typecheck` | PASS | `tsc --project tsconfig.json --noEmit`, exit 0. |
| `npm run lint` | PASS | `oxlint --deny-warnings .`, exit 0. |
| `npm run build` | PASS | Vite built 2,062 modules; esbuild produced server bundle, exit 0. Used by browser E2E. |
| `npm run test:e2e -- tests/e2e/auto-subfolder.spec.ts tests/e2e/upload.spec.ts tests/e2e/v2.spec.ts` | **FAIL** | Chromium: 31 passed, 1 failed, 32 total; 42.2s. New suite 14/14; upload suite 4/5; v2 suite 13/13. Failure detailed below. |
| `npm run test:e2e -- tests/e2e/auto-subfolder.spec.ts` | PASS | Independent repeat: Chromium 14/14; 5.1s. No retries configured in this local run. |

The 3 skipped Vitest tests are the opt-in `built Docker image (offline)` group in `tests/docker-image.test.ts` (`RUN_DOCKER_TESTS !== '1'`). Always-on Dockerfile SQL COPY contract tests ran as part of `npm test`; a built Docker container was **not** validated. `npm run test:live` was **not run**; there was no approval for live writes.

## Acceptance criteria mapping

PASS below means the stated **local/mock or static scope**, not live Google certification.

| Spec AC | Evidence | Assessment / remaining boundary |
|---|---|---|
| 1. Default name-only auto creates one direct child with markers, no public grant API | New `default auto...` browser test: default checked radio, no folder input, NFC Vietnamese/emoji/quotes, no hidden manual ID in payload; actual adapter POST JSON has exact configured root, folder MIME, fixed ID and app markers. Fake disallows unexpected APIs. | PASS (mocked). Actual parent/owner/permission inheritance needs live inspection. |
| 2. Share persists verified child; upload uses child, never root | Default-auto test holds POST to prove no share exists/public slug is 404 while pending, then observes two child GETs, completed record and persisted child. Member UI upload completes; resumable initiation `parents` equals persisted child, not root. | PASS (cross-stack mock). |
| 3. Manual ID, URL and legacy behavior; ambiguity rejected | New manual-ID and manual-URL browser tests verify local invalid-URL rejection, preserved value across toggle, normalized ID payload, no folder POST/allocation, manual upload destination. Legacy no-key API test has no request-store record. Invalid-input test rejects auto+ID. `contracts.test.ts` / `share-creation-api.test.ts` cover strict union cases. | PASS. |
| 4. Concurrency, retry, restart, DB failure do not duplicate; distinct keys remain independent | New same-key concurrent HTTP test checks retryable 409, mismatch nonretryable 409, identical completed replay, separate child for equal title/new key. Lost upstream response retains one POST/ID and re-verifies on UI retry. Lost browser 201 replays same key/payload and renders one row. Final DB trigger failure rolls back share then recovers existing child. Two reopen tests preserve saved IDs/root. `share-creation.test.ts` additionally covers stale lease fencing, changed PIN and edited/deleted replay. | PASS (mock/reopen simulation). No process-kill test or live exactly-once assertion. |
| 5. No usable share before verification; no await transaction; additive migration/restart preservation | New pending gate, POST-boundary `inTransaction === false`, real completion rollback, v2 migration plus browser upload/new auto creation, then DB reopen with unchanged old share/upload/migration timestamps and clean FK check. `db.test.ts` covers fresh/v1/v2, migration rollback/whitelist, synchronous transactions. | PASS in automated scope; transaction assertion samples side-effect boundary, not a proof over every async instruction. |
| 6. Security/ownership/origin/CSRF/body-size/no-store/privacy retained | New public DTO/no-store assertion, browser storage excludes synthetic PIN/token/capability, invalid 201-code-unit/17KiB/path/ambiguous inputs have zero allocation/reservation, child mismatch fails closed. Full passing suites include `share-folder.test.ts`, `share-creation-api.test.ts`, `security-boundaries.test.ts`, `setup-security.test.ts`, `v2-security.test.ts`. | PASS for existing automated checks, not a substitute for independent S1 security review or live permissions. |
| 7. Accessible auto/manual and stable retry UX; upload/dashboard regression | New accessible fieldset/radios, keyboard ArrowRight, 360px no overflow, disabled controls/loading, PIN clearing, retry delay at 1,999ms/2,000ms, same payload/key, explicit-new-request warning/focus, no blind retry for quota/mismatch. Existing v2 regression 13/13 and upload-member tests 4/4 pass. | **PARTIAL aggregate gate:** legacy Admin E2E is stale and fails. New feature UI tests pass. |
| 8. Docker SQL and bilingual operational contract | Always-on `docker-image.test.ts` asserts runtime COPY for schema-v3; `deployment.test.ts` / setup boundary/security tests pass. Reviewed doc diff/content for auto parent + readiness, optional manual owner/drive.file gate, no rename/delete folder effect, saved-root recovery, fixed-ID live gate and schema-3 rollback/backup warning. | PASS static/contract scope. Docker image smoke group skipped; not evidence of container runtime success. |
| 9. Full tests/typecheck/lint/build/mocked E2E, live separately | All five requested commands executed; exact outcomes above. Separate auto suite rerun also executed. | **PARTIAL:** combined E2E failed once; live gate not run. |

## Scenario/edge coverage

Applied `eng:web-testing` and `eng:ck-scenario`. Relevant dimensions: input extremes, timing, state transitions, error cascades, authorization, data integrity, integration, environment. User-role cases are grouped under authorization. Pricing/business logic and compliance policy changes are not part of this feature. Scale is regression-only (existing 50-file/200-entry v2 checks), not a load benchmark.

| Dimension | Scenarios examined | Severity | Evidence |
|---|---|---|---|
| Input extremes | Whitespace-only name; 201 UTF-16 code units / over-16KiB body; path separators and auto/manual ambiguity | High (3) | New invalid-input HTTP test; full contracts/API suites. Zero allocation/reservation asserted. |
| Timing | Concurrent same key; explicit delayed retry after lost upstream response; stale attempt outlives lease | High (3) | New concurrency/retry tests; service lease-fencing test in full Vitest run. |
| State transitions | Crash after persisted ID; crash after upstream create; final DB completion rollback and retry | High (3) | New reopen/recovery and DB-trigger cases; no share published early. |
| Error cascades | Lost Google response; lost browser 201; quota exhaustion | High (3) | New injected network failures and quota UI case; no blind POST retry/new ID. |
| Authorization | Guest/member cannot create; bad Origin/CSRF before side effect; unsuitable owner/shared-drive/trashed root | Critical (3) | Existing API/security/folder suites in full passing Vitest run; not new live claims. |
| Data integrity | Equal title/new keys get distinct children; saved child wrong parent rejected; key payload/PIN mismatch cannot overwrite destination | High / Critical / High | New same-title/mismatch tests; folder/service/API suites. |
| Integration | Fixed-ID metadata POST and markers; upload initiation destination + verify; additive v2 migration and reopen | High (3) | New real-adapter HTTP fake and SQLite/browser cross-stack tests. |
| Environment | Keyboard radio navigation; 360px layout/locked form; browser retry memory does not persist PIN/capability | Medium (3) | New browser tests; existing v2 light/dark/forced-colors/reduced-motion regression. |

Summary: 24 targets across 8 relevant dimensions (4 Critical, 17 High, 3 Medium). These are scenario targets mapped to executed suites, not 24 additional E2E tests. New suite contains 14 tests.

## Finding and reproduction

### Q1-F1 — Existing Admin E2E assumes manual folder input is always visible

- Severity: **High for the required regression gate**, not evidence that manual upload is broken. The new manual-ID/URL cross-stack tests both pass.
- Reproduce: run `npm run build`, then separately `npm run test:e2e -- tests/e2e/auto-subfolder.spec.ts tests/e2e/upload.spec.ts tests/e2e/v2.spec.ts`.
- Actual: `tests/e2e/upload.spec.ts:184` calls `getByLabel('Google Drive Folder ID / URL').fill(...)` immediately after login/title input. It times out after 10,000ms because the form now correctly defaults to auto and does not render that manual input. Playwright reports `locator.fill: Timeout 10000ms exceeded`.
- Expected test adaptation: the legacy manual regression should select **Nhập Folder ID / URL thủ công** before filling the input. Its embedded app does not inject ShareCreationService, so silently submitting keyed requests after merely selecting manual would then fail closed with 503; the fixture also needs deliberate service/store wiring for the new UI's keyed manual path. Do not weaken production fail-closed behavior to satisfy a stale fixture.
- Ownership: `tests/e2e/upload.spec.ts` is outside Q1's allowed files; left unchanged. Coordinator must assign its fixture/test adaptation and rerun the exact combined command.
- The first combined run produced normal Playwright failure artifacts in `test-results/`. The later independent run uses Playwright's output cleanup, so those artifacts are not promised as durable evidence. The failure location/message and actual counts are recorded here; no trace containing capabilities was opened or copied into this report.

No product defect was demonstrated by the new mocked scenarios. That statement is limited to the executed tests; it is not a security or live-release certification.

## Remaining gates / handoff

1. Assign Q1-F1's out-of-scope legacy test/fixture update, then repeat the full requested aggregate E2E command; do not report it PASS until observed.
2. Independent S1 security review is a separate deliverable. Q1 did not create or presume `tests/auto-subfolder-security.test.ts` exists.
3. Built Docker image smoke tests remain opt-in/not run. SQL packaging was checked statically, not by a running image.
4. **Live gate not run.** Owner/operator must explicitly approve folder/file writes and use the same OAuth owner/app `drive.file` and root to verify fixed-ID folder support, exact child parent/owner/no new anyone grant, replay, manual folder and a small real member upload. Do not broaden scope or fall back to blind POST if Google rejects fixed IDs. Do not retain secrets/capabilities in HAR/trace or perform cleanup without separate approval.
5. DB version 3 needs a verified pre-rollout backup; old binaries reject it. Restore/rollback may lose newer tombstones and cannot roll back Google folders/files. Reopen simulations here do not validate production backup/restore or justify multiple live instances.
