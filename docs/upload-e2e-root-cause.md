# RCA: hai E2E upload không đạt trạng thái hoàn tất

Ngày điều tra: 2026-11-03. Phạm vi: tìm nguyên nhân, kiểm chứng và đề xuất bản sửa; không sửa mã ứng dụng hoặc `tests/e2e/upload.spec.ts`.

## Kết luận

**Nguyên nhân gốc nằm ở mock adapter trong `tests/e2e/upload.spec.ts:46`: URL phiên upload thiếu query `uploadType=resumable`.** Server bắt buộc query này trước khi mã hóa capability. Vì vậy lỗi xảy ra ở **khởi tạo upload**, không phải route hoàn tất; assertion chờ “Đã lưu vào Drive” chỉ là nơi lỗi lộ ra.

Bản sửa tối thiểu: thêm `&uploadType=resumable` vào cuối URL mock. Giữ `upload_id` đứng trước sẽ giữ nguyên matcher Playwright hiện tại. Không cần sửa `/complete`, giao diện, timeout hoặc nới kiểm tra URL của server.

Trạng thái: điều tra hoàn tất, bản sửa được xác minh bằng test độc lập; chưa áp dụng vào spec gốc. Hai ca gốc vẫn thất bại đúng như đã tái hiện.

## 1. Bằng chứng thu thập trước khi đề xuất sửa

### Tái hiện

`npm run test:e2e` chạy 5 ca: **3 pass, 2 fail**. Hai failure:

- `tests/e2e/upload.spec.ts:272`: kéo-thả `photo-model-01.jpg`.
- `tests/e2e/upload.spec.ts:301`: picker `scene-01-take-02.mp4`.

Cả hai timeout sau 10.000 ms khi chờ nhãn thành công. Snapshot hiển thị `Chưa tải lên được · 0%`, `1 cần thử lại`, không phải queue đang chờ hoàn tất.

Trace mạng của cả hai ca trong lần chạy đầu ghi nhận:

| Bước | Kéo-thả | Picker |
|---|---|---|
| GET share | 200 | 200 |
| POST unlock | 200 | 200 |
| POST `/api/shares/:slug/uploads` | **503** | **503** |
| PUT lên Google | Không có request | Không có request |
| POST `/api/uploads/:id/complete` | Không có request | Không có request |

Response khởi tạo đã đọc từ trace:

```json
{"error":{"code":"DRIVE_UNAVAILABLE","message":"Request rejected","retryable":false}}
```

`requestId` được lược bỏ; không đưa cookie, CSRF hoặc capability vào báo cáo.

Đã chạy lại riêng spec gốc với output độc lập để giữ artifact:

```text
npm run test:e2e -- tests/e2e/upload.spec.ts --output=test-results/rca-original
2 failed, 3 passed
```

Artifact:

- `test-results/rca-original/upload-E2E-Upload-Workflow-dfcf4-ag-Drop-và-hoàn-tất-tải-lên-chromium/{error-context.md,trace.zip,test-failed-1.png}`
- `test-results/rca-original/upload-E2E-Upload-Workflow-b5f5d--và-kiểm-tra-điều-khiển-Hủy-chromium/{error-context.md,trace.zip,test-failed-1.png}`

### Git

- `git status --short`: toàn bộ mã dự án ở trạng thái untracked ngay từ đầu.
- `git log -6 --oneline`: lỗi `your current branch 'main' does not have any commits yet`.
- `git diff --stat`: rỗng vì chưa có tracked baseline.

Do đó không có bằng chứng lịch sử để quy lỗi cho một commit/thay đổi cụ thể. Không commit, push, reset hoặc cài dependency.

## 2. Ba giả thuyết cạnh tranh và kết quả kiểm chứng

| Giả thuyết | Kiểm chứng cụ thể | Kết quả |
|---|---|---|
| Mock adapter trả capability không hợp lệ | Đối chiếu URL ở `upload.spec.ts:46` với `server/google.ts:68-79`; test diagnostic dùng đúng dạng URL thiếu query và đi qua router + service + cipher thật | **Xác nhận**: validator ném `INVALID_UPLOAD_URL`; khởi tạo trả 503 không retry; DB `retryable_error`, chưa có ciphertext; `verifyFile` chưa được gọi |
| Route `/complete` bị lỗi hoặc từ chối metadata | Trace gốc không có request `/complete`; test router chỉ đổi URL phiên sang hợp lệ, giữ nguyên implementation route/service; chạy cả metadata ảnh 23 B và video 24 B | **Loại khỏi nguyên nhân hai ca này**: create trả 201, complete trả 200 `completed`, verify dùng metadata đã lưu, reservation về 0 |
| Web UI/UploadMachine bị kẹt, sai selector hoặc bundle cũ | Unit/UI hiện có pass; build lại web; probe Chromium dùng UI thật, router thật và mock URL hợp lệ; cả kéo-thả và picker được kiểm tra DB, response, nhãn và progress | **Loại khỏi nguyên nhân hai ca này**: 2/2 browser probe pass, nhãn thành công hiện đúng, progress 100%; picker bỏ khỏi danh sách được |

Đây không phải kết luận rằng route/UI không thể có lỗi khác; chúng không gây failure đang điều tra.

## 3. Chuỗi nhân quả trong mã

1. `tests/e2e/upload.spec.ts:44-47` trả:
   ```text
   https://www.googleapis.com/upload/drive/v3/files?upload_id=mock-upload-...
   ```
2. `POST /api/shares/:slug/uploads` gọi `UploadService.initiate()` (`server/uploads.ts:189-191`).
3. `initiate()` đã lưu Drive ID rồi nhận phiên từ mock (`server/uploads.ts:72-77`), gọi `SessionCipher.encrypt()` trước khi cập nhật `ready` (`:78`).
4. `server/upload-store.ts:36` gọi validator thật trên URL để mã hóa.
5. `server/google.ts:73` bắt buộc `url.searchParams.get('uploadType') === 'resumable'`. Giá trị mock là `null`, nên ném `GoogleDriveError('INVALID_UPLOAD_URL')` (`:78`).
6. `initiate()` catch chuyển upload từ `initiating` sang `retryable_error`, ghi `DRIVE_UNAVAILABLE` (`server/uploads.ts:81-85`). Không tạo capability sẵn sàng cho browser.
7. Error handler ánh xạ `INVALID_UPLOAD_URL` thành `DRIVE_UNAVAILABLE`, HTTP 503, `retryable=false` (`server/uploads.ts:210-216`). Đây là chủ đích fail-closed, không phải sự cố Google thật.
8. `web/api.ts:58-65` chuyển response thành `ApiError`; `web/upload-machine.ts:185` thất bại khi create, và `:240-243` chuyển sang `failed` vì không retryable. UI ở `web/App.tsx:195-202` hiển thị failure và 0% chính xác.
9. Chỉ khi upload bytes hoàn tất, machine mới gọi `api.complete()` (`web/upload-machine.ts:172-178,219-226`). Trong hai ca gốc chưa tới đoạn này.

### Các dấu hiệu không phải nguyên nhân

- Mock PUT trả ID ngẫu nhiên `google-file-*`, size `1024`, MIME `image/jpeg` dù video: không gây lỗi hiện tại. `web/drive-transport.ts:106-108` chỉ dùng HTTP 200/201 để xác nhận chunk cuối, không dùng JSON metadata; backend mock `verifyFile` trả metadata từ tham số server (`upload.spec.ts:48-60`). Các giá trị này chưa hề được dùng trong failure gốc.
- Mock không mô phỏng CORS Google thật: không gây lỗi hiện tại vì chưa có PUT. Probe Chromium chạy thành công với cùng cơ chế `page.route().fulfill()`.
- Log `/debug-test` 404 nằm trong ca Admin đã pass; không liên quan upload.
- File ảnh/video giả không có preview hợp lệ: UI có fallback; probe dùng cùng bytes vẫn upload hoàn tất.
- Thêm thời gian chờ không thay đổi lỗi không retryable đã đưa queue vào `failed`.

## 4. Đề xuất bản sửa cụ thể

### Bản sửa tối thiểu — ưu tiên

Tại `tests/e2e/upload.spec.ts:46`:

```diff
-      uploadUrl: `https://www.googleapis.com/upload/drive/v3/files?upload_id=mock-upload-${randomUUID()}`,
+      uploadUrl: `https://www.googleapis.com/upload/drive/v3/files?upload_id=mock-upload-${randomUUID()}&uploadType=resumable`,
```

Giữ nguyên `page.route('https://www.googleapis.com/upload/drive/v3/files?upload_id=*', ...)` tại dòng 130. Dấu `*` cuối tiếp tục khớp phần query bổ sung; **đã xác minh trong browser probe**.

Không sửa `server/google.ts` để chấp nhận URL thiếu query: điều đó nới contract capability bảo mật chỉ nhằm chiều fixture sai.

### Nếu muốn query theo thứ tự canonical

Nếu đặt `uploadType=resumable` trước `upload_id`, phải đổi matcher dòng 130 vì matcher cũ bắt đầu bằng `?upload_id=`. Dùng predicate không phụ thuộc thứ tự query:

```ts
await page.route((url) =>
  url.protocol === 'https:' &&
  url.hostname === 'www.googleapis.com' &&
  url.pathname === '/upload/drive/v3/files' &&
  url.searchParams.get('uploadType') === 'resumable' &&
  Boolean(url.searchParams.get('upload_id')),
  async (route) => {
    // Giữ nguyên phần xử lý query/chunk hiện tại.
  },
);
```

Cả biến thể canonical + predicate và biến thể tối thiểu + matcher cũ đều đã chạy probe 2/2 pass. Bản cuối của probe lưu trong repo là biến thể tối thiểu.

## 5. Kiểm chứng độc lập và trạng thái thay đổi

Chỉ thêm hai file kiểm chứng, không sửa spec gốc hoặc mã production:

- `tests/upload-e2e-contract.test.ts`: 4 test assertion đúng hành vi lỗi và đối chứng URL hợp lệ. Hai trường hợp được so sánh qua cùng fixture/router/service; biến khác biệt là URL.
- `tests/e2e/upload-contract-probe.spec.ts`: 2 test Chromium xác minh đề xuất với UI thật và mock adapter tuân thủ contract. Có assert create 201, complete 200, DB `completed`, gọi verify với đúng logical upload, một PUT, nhãn thành công và 100%; picker có assert bỏ khỏi danh sách.

Probe cuối sau build lại web:

```text
RCA drop: POST /api/shares/rca-drop/uploads 201 -> POST /api/uploads/<id>/complete 200; PUTs=1; DB=completed
RCA picker: POST /api/shares/rca-picker/uploads 201 -> POST /api/uploads/<id>/complete 200; PUTs=1; DB=completed
2 passed
```

| Lệnh đã chạy | Kết quả |
|---|---|
| `npm run test:e2e` | FAIL: 2 fail, 3 pass, trước khi thêm probe |
| `npm run test:e2e -- tests/e2e/upload.spec.ts --output=test-results/rca-original` | FAIL: 2 fail, 3 pass, spec gốc không sửa |
| `npm test -- tests/uploads.test.ts tests/google.test.ts tests/upload-machine.test.ts tests/ui.test.tsx` | PASS: 4 files, 110 tests |
| `npm test -- tests/upload-e2e-contract.test.ts` | PASS: 1 file, 4 tests |
| `npm test` | PASS: 18 files, 393 tests, gồm diagnostic mới |
| `npm run build:web` | PASS; hash JS/CSS giống bundle được dùng khi tái hiện lỗi, loại trừ stale web assets |
| `npm run test:e2e -- tests/e2e/upload-contract-probe.spec.ts --output=test-results/rca-probe` | PASS: 2 tests, với web vừa build |
| `npm run typecheck` | PASS ở lần kiểm chứng cuối |
| `npm run lint` | PASS ở lần kiểm chứng cuối |

Trong lần đầu typecheck diagnostic helper, TypeScript báo tham số `unknown` không phù hợp Supertest `.send()`; đã sửa riêng kiểu helper thành `object` rồi typecheck lại pass. Không có sửa ứng dụng để làm test pass.

**Không tuyên bố spec gốc đã được sửa hoặc toàn bộ E2E đã xanh.** Chưa áp dụng patch tối thiểu vào spec gốc theo phạm vi yêu cầu điều tra/đề xuất.

## 6. Phòng tái diễn và giới hạn

1. Áp dụng patch một dòng ở trên, sau đó chạy lại `npm run test:e2e`; kỳ vọng phải được xác nhận bằng lần chạy mới, không suy từ probe.
2. Dùng builder/fixture capability chung tuân thủ `validateUploadUrl`; thêm assertion validator trên URL mock để lỗi contract lộ ngay, không chờ 10 giây ở nhãn UI. Giữ test từ chối URL thiếu `uploadType=resumable`.
3. Trong hai test gốc, chờ và assert response create 201/`ready` trước, rồi response complete 200/`completed`, sau đó assert UI. Cách này định vị lỗi theo tầng mà không log capability/cookie/CSRF.
4. Matcher URL nên dựa vào `URL.searchParams` nếu fixture có thể đổi thứ tự query. Không thêm query trước `upload_id` mà bỏ qua matcher.
5. Playwright hiện dùng `dist/web` có sẵn (`upload.spec.ts:31`) nhưng `test:e2e` không build. Quy trình chạy E2E nên build web trước hoặc có pretest bước build để tránh kiểm tra asset cũ. Trong điều tra này đã build lại và xác minh hash không đổi.
6. `.github/workflows/ci.yml` hiện chạy unit/typecheck/lint/build, chưa chạy E2E. Thêm job Chromium sau build và lưu trace khi fail (không cài dependency trong phiên điều tra này).
7. Không coi browser mock thành bằng chứng Google/CORS thật hoạt động; điều tra không dùng Google credentials hoặc gửi media tới Google. Integration/live gate vẫn cần độc lập.
8. Hai diagnostic file là tài sản điều tra; khi hợp nhất bản sửa, có thể rút gọn chúng thành regression coverage dùng fixture chung để tránh hai bản sao setup lệch nhau. Không thay thế hai ca gốc bằng probe để che lỗi.
9. Artifact trace chứa cookie/CSRF thử nghiệm; giữ nội bộ, không đăng trace thô lên báo cáo công khai.
