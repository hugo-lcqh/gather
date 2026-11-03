# T07 — Setup / deployment QA report

- Date: 2026-11-03.
- Spec: `gdrive-team-uploader-setup-rclone/spec.md`, sections 3–10 (external coordinator spec).
- Scope: only `tests/setup-boundaries.test.ts` and this report. No product code, dependencies, credentials, infrastructure, publication or Drive data were changed.
- **Release verdict: NOT READY.** Offline checks pass with one explicitly expected failure; headless mock E2E fails. Live Google and deployment acceptance remain blocked by operator approval/evidence, not silently passed.

## 1. Baseline and evidence limits

`git status --short --branch` reports **No commits yet on main** and source directories are untracked. `git diff --stat` and `git diff --cached --stat` both return no output. There is therefore no committed implementation delta to compare: this review compares the available T01–T06 source/tests/runbooks with the spec. An empty diff is not a clean-source or secret-scan result.

Reviewed the origin/Drive adapter, OAuth helper and tests, API/auth/upload/store/DB lifecycle, CI/publishing, Google setup, rclone preservation and operations contracts. Existing scripts and installed Chromium were used; no package/browser installation was attempted. No `.env`, operator client JSON, rclone config or real token was read. Test fixture files are isolated inside a new `.setup-boundaries-test-*` directory under the repo and removed by teardown; SQLite connections are closed. Existing suites also create their own temporary fixtures/build outputs.

Terminology:

- **AUTO/OFFLINE:** executed assertions against local code/SQLite/cipher or document contracts.
- **MOCK:** Google/OAuth/XHR behavior is injected or intercepted; no actual consent, Drive upload, CORS or ownership proof.
- **LIVE:** requires evidence from the approved owner/account, actual HTTPS origin and deployment.
- **BLOCKED:** not run because authorization, environment or evidence is absent. This is not PASS.

## 2. Actual command results

Commands were run separately, not as a short-circuit shell chain. All results below were observed in this T07 run.

| Command | Observed result | Classification / qualification |
| --- | --- | --- |
| `npm run typecheck` | Final run PASS, exit 0 | Full TypeScript check. Earlier new-test literal inference error was corrected in the test only. |
| `npm run lint` | PASS, exit 0 | `oxlint --deny-warnings .`. |
| `npm test -- tests/setup-boundaries.test.ts` | Final targeted run: **21 passed, 1 expected fail (22)**, exit 0 | 18 setup cases, 2 persistent recovery cases, 1 chunk integration case and QA-01 expected failure. An earlier 21-case run had 2 fixture failures because a placeholder idempotency key was not UUIDv4; fixture fixed, then 21/21 passed. |
| `npm test -- tests/setup-boundaries.test.ts -t QA-01` | **FAIL**, exit 1, `ApiError: INVALID_REQUEST` | Diagnostic run with the QA-01 `it.fails` marker temporarily removed. Marker restored afterward; no product change. This confirms a real failing expectation, not an unexecuted todo. |
| `npm test` | Final run: **17 files passed; 388 passed, 1 expected fail (389)**, exit 0 | Unit, local integration, document contracts and jsdom UI. Green exit explicitly includes QA-01; it does not clear the defect. Earlier run before adding QA-01: 17 files / 388 tests passed. |
| `npm run build` | PASS, exit 0 | Vite production frontend and esbuild Node server. Not a Docker image or deployment test. |
| `npm run test:e2e` | **FAIL**, exit 1: **2 passed / 3 failed (5)** | Installed headless Chromium; built static frontend + in-process Express/SQLite, mocked server Drive adapter and browser Google route interception. |
| `npm run test:e2e -- --grep "Kéo thả"` | **FAIL**, exit 1: **1 failed** | Reproduces the no-PIN failure in isolation, excluding inter-test ordering/rate-limit contamination as the explanation for this failure. |
| `git check-ignore -v -- .env.google-setup dist/web/index.html test-results/example.log` | Exit 0; all three paths ignored | Confirms pathname ignore boundary only; does not inspect actual credentials or prove publication hygiene. |

`npm run test:live` was **not run**: no `tests/live-*.test.ts` exists, and no live consent/create/upload approval or credentials were provided. Docker build/run, public TLS/tunnel, GitHub Actions execution, secret scanner, real restart and off-host disaster recovery were not executed; their document/fixture checks must not be presented as live evidence.

## 3. New regression coverage

`tests/setup-boundaries.test.ts` adds **22 executed cases** without real credentials:

1. **5 exact-origin cases:** development 5173/build 3000, localhost/IPv6 loopback and public HTTPS agree between `validateOrigin` and `GoogleDriveAdapter`; path, trailing slash, query, fragment, public HTTP and loopback lookalike fail before fetch.
2. **5 helper-to-adapter ownership cases:** Editor-only, Shared Drive, missing `canAddChildren`, trashed folder and mismatched returned ID. All fail closed, save no credentials, make no Drive mutation and write no stdout/stderr. A global fetch trap verifies the injected path does not fall through to real networking.
3. **4 ambiguous-create cases:** lost network response, simulated timeout rejection, 429 and invalid JSON. Exactly one create attempt; safe `SETUP_CREATE_OUTCOME_REQUIRES_REVIEW`; no output, PATCH, DELETE or automatic retry. Timeout here is an injected rejection, not a real five-minute wait; actual OAuth deadline/abort behavior is covered by existing helper tests with fake timers.
4. **4 input extremes:** empty/corrupt client file, Web rather than Desktop JSON and secret exceeding the helper's scalar bound. Failure precedes listener/browser/fetch.
5. **QA-01 expected failure:** routes the real `ApiClient` into the real Express app via Supertest, showing valid no-PIN `{}` works but the client's unlock operation fails. `it.fails` is explicit and must be removed with the product fix; it is not a release waiver.
6. **Restart fixture:** real file-backed SQLite close/reopen retains share, upload identity, offset, reservation, lease and encrypted capability for **2 GiB + 7 bytes of metadata**, with stable key/instance. Old admin/share sessions fail on a new `AuthService`; fresh login works; same idempotency key does not allocate again; completion verifies persisted metadata and releases the reservation. This is reconstruction of services, not a container/process crash test or transfer of a 2 GiB file.
7. **Backup/restore fixture:** real SQLite online backup with WAL enabled, integrity/FK/schema checks, exact share/upload recovery, no plaintext capability in snapshot, recovery-point isolation and failure to decrypt with a changed key. Correct key succeeds. No server or Google maintenance is started on the restored DB.
8. **Queue + XHR transport integration:** simulated timeout after optimistic progress → zero-body status probe → `308/Range` acknowledged offset → short final chunk → backend verification before 100%. Uses production `UploadMachine` and `XhrDriveTransport` with fake XHR, not a mocked transport. Verifies no whole-file read/OAuth header, credentials disabled, one logical create and an empty new queue after reload reconstruction.

Existing executed coverage complements these tests: `google-connect.test.ts` (PKCE/state/replay/five-minute timeout/cancel/0600/exclusive/symlink output), `google.test.ts` (owner/metadata/quota/revoke), `drive-transport.test.ts` and `upload-machine.test.ts` (308/Range, lost response, retries, pause/cancel), `reconcile.test.ts`, `auth.test.ts`, `security*.test.ts`, `deployment.test.ts` and `github-publishing.test.ts`.

## 4. Findings and reproduction — no product fixes applied

### QA-01 — HIGH: sender cannot enter a no-PIN share

- **Observed:** full E2E drag/drop case times out waiting for the sender workspace; picker case times out waiting for the file input. The isolated drag/drop run reproduces the same failure. UI remains on the name form with a safe generic error; no media upload is reached.
- **Cause:** `web/api.ts` `ApiClient.unlockShare` always POSTs `{passcode}`. `web/App.tsx` uses it with an empty PIN for no-PIN shares. In `server/uploads.ts`, the `passcode_hash === null` branch invokes `completeUploadRequestSchema`, which only allows `{}`; `{passcode: ''}` is rejected with HTTP 400 / `INVALID_REQUEST`.
- **Reproduce:** `npm run build`, then `npm run test:e2e -- --grep "Kéo thả"`. Offline contract reproduction: temporarily remove only `it.fails` from the QA-01 test and run `npm test -- tests/setup-boundaries.test.ts -t QA-01` (this diagnostic was actually executed and failed).
- **Impact:** links without a PIN cannot be used from the shipped client. PIN-protected unlock E2E passes, but that does not validate no-PIN behavior or upload completion.
- **Required follow-up:** authorized implementation task must reconcile the client/server contract, retain strict DTO validation, remove the expected-failure marker, then rerun unit/build/full E2E. Do not weaken origin, CSRF or cookies as a workaround.

### QA-02 — MEDIUM: existing Admin E2E assertion disagrees with binary unit display

- **Observed:** Admin login and share creation reach the success UI, but `tests/e2e/upload.spec.ts:197` expects `3 GB / file`; actual card contains `3 GiB / file`. This is an assertion/display contract discrepancy, not evidence that Admin creation failed.
- **Reproduce:** `npm run build`, then `npm run test:e2e`; first case fails at that text assertion. The preview formatter uses binary unit labels; the form currently explains its GB-to-GiB interpretation.
- **Required follow-up:** owner of the E2E/UI contract should approve the intended unit label and update the appropriate test/implementation. `tests/e2e/upload.spec.ts` is outside T07's edit allowlist, so it was not changed.

### Evidence handling / limitations

The latest focused Chromium failure leaves local artifacts under `test-results/upload-E2E-Upload-Workflow-dfcf4-ag-Drop-và-hoàn-tất-tải-lên-chromium/` (`error-context.md`, screenshot, video, trace). Its DOM evidence shows the name form and generic request error. The focused Playwright run can replace artifacts from the earlier full run; the full-run counts and sanitized failure details above are the retained record, not a claim that all earlier artifacts still exist.

Artifacts came only from the existing fake-Drive harness. Its configured tracing/screenshot/video must **not** be reused for live Drive without a separately approved redacted-evidence procedure: session capability/cookies could be captured. Build/test artifacts remain ignored; do not publish them. This QA task is not the final secret/data scan: T08 and the publication inventory must still review untracked candidate source/fixtures/docs, including historical IDs in pre-existing E2E fixtures, before GitHub release.

## 5. Setup/deployment checklist: automated versus live

| Contract | Automated result actually available | Live/operator state and gate |
| --- | --- | --- |
| Exact dev/build/public origin; CORS/CSRF/cookie/CSP stay strict | PASS offline, shared origin + security tests. No security flags changed. | **BLOCKED:** actual HTTPS/preview isolation and proxy forwarding not exercised. |
| Desktop owner OAuth, own app/client, only `drive.file` | PASS mocked PKCE/state/scope/output tests. Rclone/client import discouraged by docs. | **BLOCKED D1:** owner account/audience, new-folder choice or separate Picker task, consent and folder-create authorization. A Folder ID is not permission. |
| Folder and uploaded file ownership | PASS mocked owner permission-ID/type/parent/appProperties checks, including setup rejection paths. | **BLOCKED:** prove real folder access and actual destination-file owner permission ID. Folder/editor access and bootstrap success alone cannot prove upload ownership. |
| Per-link admin destination; sender cannot select parent | PASS local API/strict DTO tests. | **BLOCKED:** actual configured link and owner folder; QA-01 also blocks no-PIN browser flow. |
| Small image; video ≥500 MiB; ≥2 GiB only if approved | Input/metadata limits and chunk behavior tested locally. New persistence fixture records 2 GiB + 7 bytes without allocating/reading that content. | **BLOCKED:** owner-approved files/quota/bandwidth; no claim of a large-file live transfer. |
| Direct browser → Google bytes, PUT/preflight/CORS/308/Range | PASS fake XHR integration; existing E2E interceptions are MOCK and completion flows did not run to completion. | **BLOCKED:** actual origin, Google PUT, exposed Range and status query must be observed; metadata-only bootstrap/health is insufficient. |
| Pause/resume/retry/network interruption/lost final response | PASS unit/integration with simulated responses; backend completion gate tested. | **BLOCKED:** supervised interruption on real upload, confirmed acknowledged offset, completion and no duplicate ID; no queue-after-reload guarantee. |
| Cancel and revoke | PASS mocked cancel/race/reconciliation; reports `upstreamRevoked: false`. | **BLOCKED:** no promise that issued bearer capability is immediately revoked; deletion/cleanup requires independent permission. |
| Persistent single instance, volume, stable keys/pepper/instance | PASS Docker/runbook contracts + real SQLite service reconstruction. Auth is deliberately process-local. | **BLOCKED D3:** approved host/disk/HTTPS/budget; stop-before-start restart drill on real deployment, same shares/uploads, fresh login. Never infer durable login from `auth_sessions` table. |
| Backup/restore | PASS SQLite snapshot/decryption regression; existing deployment tests execute documented backup/verify scripts on offline WAL fixtures and reject corrupt/missing sources. | **BLOCKED:** deployed volume permissions, encrypted off-host backup, provenance/checksum, RPO/RTO, matching secret versions and staging restore drill. Do not copy live main SQLite or mix stale WAL/SHM. |
| Rollback | PASS documentation/schema contract; restore fixture preserves recovery point only. | **BLOCKED:** compatible image digest/schema/keys and stop-old-before-start; DB rollback does not undo Google files. No production restore performed. |
| Vercel full-stack compatibility | PASS document assertions explicitly reject as-is Functions; frontend-only split requires separate ADR. | **NOT SUPPORTED as-is.** Need persistent backend; do not add serverless adapter/config to force a green build. |
| CI / GitHub publication | PASS offline workflow/runbook contracts; Node matrix, lockfile, contents-read, no prod/live secrets; CI intentionally does not install/run browsers. | **BLOCKED D2:** candidate/untracked scan + T08, GitHub auth/owner/name/visibility and explicit commit/create/push authorization; no publication or hosted CI result claimed. |
| Rclone data preservation | Reviewed ID-aware manifest/collision/checksum/shortcut/owner gates; no runtime dependency/execution added. | **BLOCKED D4:** separate inventory/copy/tool/collision approval. No config read, inventory, dry-run, copy, dedupe or deletion executed; no completeness/ownership migration claim. |

## 6. Scenario review (ck:scenario)

Dimensions analyzed: Input Extremes, Timing, State Transitions, Environment, Error Cascades, Authorization, Data Integrity, Integration and Compliance. User Types is folded into Authorization (owner/operator/admin/sender); Scale is folded into input/large-file metadata and the existing bounded queue/admission limits (no new capacity promise); Business Logic is skipped because setup has no billing/pricing. Three scenarios per analyzed dimension:

| # | Dimension | Scenario | Severity | Expected behavior / evidence status |
| --- | --- | --- | --- | --- |
| 1 | Input Extremes | Empty/corrupt/Web client JSON | High | Fail before consent; new tests PASS. |
| 2 | Input Extremes | Oversized secret / Unicode or control-character folder name | Medium | Reject oversized/control input, preserve valid Unicode; new/existing helper tests PASS. |
| 3 | Input Extremes | Zero/unsafe size versus multi-GiB metadata | High | Reject invalid values; persist exact valid bytes without whole-file read; offline PASS, live large-file BLOCKED. |
| 4 | Timing | Callback state replay/concurrent redemption | Critical | Single use/exchange; existing helper tests PASS/mock. |
| 5 | Timing | Timeout after chunk may have committed | High | Query acknowledged Range before resume; new transport integration PASS/mock. |
| 6 | Timing | Concurrent writers to setup output | High | Exclusive create; one winner, no overwrite; existing helper tests PASS/offline. |
| 7 | State Transitions | Missing refresh token after consent | High | No partial output; existing helper tests PASS/mock. |
| 8 | State Transitions | Restart loses login but retains upload/share | Medium | Reauthenticate; same DB/key/instance/idempotency; new fixture PASS, real host BLOCKED. |
| 9 | State Transitions | Create succeeded but output cannot be written | High | Operator review, no retry/delete; existing helper tests PASS/mock. |
| 10 | Environment | Public HTTP, trailing slash or preview mismatch | High | Exact origin fail closed; new/security tests PASS/offline, real proxy BLOCKED. |
| 11 | Environment | Deploy unchanged SQLite/timer app to Functions | High | Reject as-is deployment; document contracts PASS, persistent host choice BLOCKED. |
| 12 | Environment | Multiple processes/volume loss across recreate | High | One instance, stop-before-start, fixed volume; docs PASS, deployment drill BLOCKED. |
| 13 | Error Cascades | Lost/429/malformed create response | High | Safe uncertain-outcome error, one create, no deletion; new tests PASS/mock. |
| 14 | Error Cascades | Revoke/invalid_grant/Testing expiry | High | Stop new sessions and fail readiness after maintenance; adapter mocks PASS, real revoke BLOCKED. |
| 15 | Error Cascades | Output permissions/disk failure or symlink | High | No overwrite/leak; file/symlink tests PASS/offline; actual disk-full not simulated. |
| 16 | Authorization | Editor-only/Shared Drive/wrong folder ID | High | No credentials saved or upload session granted; new/existing tests PASS/mock. |
| 17 | Authorization | No-PIN sender joins shared link | High | Should unlock; **QA-01 FAIL**, explicit expected-failure regression. |
| 18 | Authorization | Wrong owner or browser-forged completion metadata | Critical | Verify persisted identity/parent/owner/appProperties; existing mocks PASS, real owner BLOCKED. |
| 19 | Data Integrity | Live-main-only copy omits WAL commits | High | Online backup or stopped snapshot; documented script test PASS/offline. |
| 20 | Data Integrity | Restore with stale sidecars or different key | High | Fresh restore target and matching key; new key test + document fixtures PASS, host drill BLOCKED. |
| 21 | Data Integrity | Same-name/size migration entities or missing checksum | Critical | Preserve source-ID mapping, stop for collision policy; runbook reviewed, execution BLOCKED. |
| 22 | Integration | Google CORS does not expose Range/allow PUT | High | Block rollout; fake transport is not live evidence; LIVE BLOCKED. |
| 23 | Integration | Existing folder outside app's `drive.file` access | High | Do not widen scope; stop for Picker/new-folder decision; mocks/docs only, D1 BLOCKED. |
| 24 | Integration | Admin size unit text drift | Medium | Consistent approved UI/assertion; **QA-02 FAIL** in existing E2E. |
| 25 | Compliance | Token/capability in stdout/HAR/trace | Critical | Sanitize/no capture live; new no-output checks PASS/mock, live artifact policy BLOCKED. |
| 26 | Compliance | Initial untracked source published without complete scan | Critical | Inventory/scan before approval; runbook/CI tests PASS, T08 + D2 pending. |
| 27 | Compliance | Copy permission mistaken for source cleanup permission | Critical | No deletion; D4/cleanup separate, no migration execution performed. |

Severity totals: **Critical 6, High 18, Medium 3, Low 0 — 27 scenarios across 9 dimensions.** Passing mock/document coverage is not a waiver for the unexecuted Critical/High live gates above.

## 7. Handoff / next actions

1. Assign an implementation fix for **QA-01** and an explicitly scoped E2E/UI-contract update for **QA-02**. T07 cannot edit their product/E2E files. Remove `it.fails` only when correct no-PIN behavior is implemented, and rerun all five gates; do not call the current green unit exit a clean regression result.
2. Run T08 security gate and the candidate/untracked-file publication scan after final code changes. No claim of zero Critical/High security findings is made here.
3. Ask the operator to confirm **D1** (owner/audience and new folder versus separately authorized Picker), **D3** (single-instance persistent host, public HTTPS and budget), then authorize consent/create and live upload tests explicitly. Keep tokens private; no worker credential handoff. D2 publication and D4 migration/cleanup are separate approvals and are not prerequisites for offline QA.
4. Only after approval: run read-only bootstrap and supervised browser gate (PIN and no-PIN; image/video; timeout/pause/resume; metadata owner/folder); then deployed restart, backup and offline staging restore drills with original keys. Record redacted per-case PASS/FAIL/BLOCKED and evidence references, never capabilities/tokens/raw inventories. Cleanup is not implied by permission to create test files.

**T07 deliverables are prepared; release remains blocked by QA-01, QA-02 and the explicitly unexecuted operator/live gates.**
