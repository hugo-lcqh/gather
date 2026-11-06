# Spec: Nhiều tài khoản Google cho Gather

Trạng thái: **ĐÃ DUYỆT (rev 3)** · Ngày: 2026-11-06 · Người yêu cầu: chủ dự án

Rev 2 (review): thêm chuyển link sang tài khoản khác, tài khoản mặc định, nhập OAuth client trong trang admin; lưu OAuth state vào SQLite (an toàn khi có nhiều tiến trình), mỗi upload ghi lại tài khoản của nó, tài khoản `disabled` vẫn xác minh được upload đang chạy, không revoke token cũ khi kết nối lại, đổi client ID ⇒ `needs_reauth`. Các mục đánh dấu **[XÁC MINH]** là giả định về code hiện tại mà architect phải kiểm tra trước khi chia việc.

## 1. Mục tiêu

Hiện Gather chỉ dùng **một** tài khoản Google, cấu hình cứng bằng env (`GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN`, `DRIVE_FOLDER_ID`) và phải chạy helper `tools/google-connect.ts` ở máy local mỗi lần đổi tài khoản.

Mục tiêu:
- **Setup nhanh:** lần đầu, admin làm theo hướng dẫn trong trang admin, dán OAuth Web client vào, không sửa env, không restart app trên cPanel.
- **Nhiều tài khoản:** bấm “Kết nối tài khoản Google”, chọn tài khoản ở Google, quay về là dùng được. Lặp lại cho từng tài khoản.
- **Chọn và chuyển tài khoản:** đặt tài khoản mặc định; chọn tài khoản khi tạo link; chuyển link đang có sang tài khoản khác cho các lần upload sau.

**Người dùng:** chỉ admin (một người, đăng nhập bằng `ADMIN_PASSWORD`). Người gửi (sender) không thấy và không chọn tài khoản.

**Vì sao:** chia 15 GB miễn phí của mỗi tài khoản cho nhiều nhóm/dự án; khi một tài khoản sắp đầy thì chuyển link sang tài khoản khác; không phải sửa env hay redeploy.

### Tiêu chí hoàn thành

1. Chưa có OAuth client ⇒ trang admin hiện hướng dẫn 4 bước, có nút copy redirect URI. Dán Client ID/Secret (hoặc file JSON tải từ Google Cloud) và nhập lại mật khẩu admin ⇒ nút “Kết nối tài khoản Google” xuất hiện ngay, không restart.
2. Bấm “Kết nối”, chọn tài khoản ở Google, quay về `/admin` thấy tài khoản mới (email, dung lượng trống, trạng thái “Hoạt động”) và thư mục gốc “Gather Uploads” đã được tự tạo.
3. Một tài khoản được đánh dấu **mặc định**; đổi mặc định bằng một cú bấm. Link mới chọn sẵn tài khoản mặc định.
4. Form “Tạo link mới” có ô chọn tài khoản (email + dung lượng trống); link lưu file vào Drive của đúng tài khoản đó.
5. “Chuyển tài khoản” trên một link: tạo thư mục mới ở tài khoản đích; upload **mới** vào tài khoản đích; file cũ ở nguyên tài khoản cũ và vẫn được xác minh/đối soát đúng; upload đang chạy dở hoàn tất ở tài khoản cũ.
6. Upload, `verifyFile` và `reconcile` luôn dùng đúng tài khoản **của chính upload đó**, kể cả khi nhiều tài khoản chạy song song.
7. Deployment hiện tại (một tài khoản từ env) **chạy nguyên trạng** sau nâng cấp; mọi link cũ không đổi.
8. Mỗi tài khoản có trạng thái riêng (hoạt động / cần cấp quyền lại / đã tắt / lỗi) và dung lượng trống, hiển thị trong admin.
9. Xóa tài khoản thu hồi token ở Google và không làm mất file đã upload.
10. Refresh token và client secret không bao giờ xuất hiện trong response API, log, lỗi, URL hay frontend.

### Ngoài phạm vi (v1)

- Người gửi chọn tài khoản. Di chuyển file đã upload sang Drive khác. Nhiều admin / phân quyền theo tài khoản.
- Service Account, Shared Drive (giữ giới hạn hiện tại, xem `docs/google-setup.md`).
- Google Picker / nhập Folder ID thủ công cho tài khoản DB (dưới `drive.file` hầu như không truy cập được thư mục cũ). Tài khoản env vẫn dùng `DRIVE_FOLDER_ID` như cũ.
- Tự động chuyển link khi hết dung lượng. Tự động nhập tài khoản env vào DB.

## 2. Hiện trạng liên quan

| Thành phần | Hiện tại | Ảnh hưởng |
| --- | --- | --- |
| `server/main.ts` | Tạo **một** `GoogleDriveAdapter` từ env, truyền cho `UploadService`, `ShareCreationService`, `DriveStatusCache` | Thay bằng `DriveRegistry` |
| `server/google.ts` | Adapter giữ access token + refresh; `checkFolderAccess` bắt buộc owner = tài khoản, `canAddChildren` | Giữ; thêm `createAppRootFolder`, `getAboutUser` (+ quota) |
| `server/uploads.ts` / `reconcile.ts` | `service.drive` dùng chung | Chọn adapter theo `upload.account_id` |
| `server/drive-status.ts` | Cache trạng thái theo `folderId` | Khóa theo `(accountId, folderId)`, thêm quota |
| `server/schema*.sql`, `db.ts` | Migration 1–3, `db.ts` từ chối version khác | Thêm migration 4 (additive) |
| `server/upload-store.ts` | `SessionCipher` AES-256-GCM, khóa `UPLOAD_URL_ENCRYPTION_KEY`, có `key_version` | Dùng lại cho token, client secret, PKCE verifier |
| `server/auth.ts` | Cookie admin `SameSite=Strict` | Callback OAuth từ Google không mang cookie này (mục 3.3) |
| `shares` | Không có cột tài khoản; `share_creation_requests` có idempotency + `request_hash` | Thêm `account_id`, đưa vào hash |

**[XÁC MINH]** trước khi chia việc:
- (a) Bảng `uploads` đã lưu `folder_id` (thư mục đích lúc tạo session) chưa, và `verifyFile`/`reconcile` so parent với `upload.folder_id` hay `share.folder_id`? Spec cần thư mục của **upload** để chuyển link không làm hỏng upload cũ.
- (b) Có trạng thái nào trong RAM bắt buộc phải nhất quán giữa các tiến trình không (Passenger trên cPanel có thể chạy >1 tiến trình hoặc tắt app khi rảnh)? Spec giả định có thể nhiều tiến trình.
- (c) `/admin` có bị server chặn theo cookie admin không, hay chỉ là SPA tĩnh gọi API? (ảnh hưởng trang đích sau callback, mục 3.3)
- (d) `ShareCreationService` tạo một thư mục con cho mỗi link dưới `DRIVE_FOLDER_ID` bằng `generateFileId` + `appProperties` để phục hồi idempotent đúng không? Chuyển link sẽ dùng lại cơ chế này.

Mọi lời gọi Drive xảy ra **phía server**; trình duyệt chỉ PUT dữ liệu lên URL resumable session đã cấp. Vì vậy đổi tài khoản không đụng tới luồng upload ở trình duyệt.

## 3. Thiết kế

### 3.1 Dữ liệu — migration 4 (`server/schema-v4.sql`, chỉ thêm)

```sql
CREATE TABLE google_accounts (
  id TEXT PRIMARY KEY NOT NULL,             -- UUID v4
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  permission_id TEXT NOT NULL,              -- Drive user.permissionId, đối chiếu owner
  oauth_client_id TEXT NOT NULL,            -- client đã cấp refresh token này
  root_folder_id TEXT,                      -- NULL khi status = 'provisioning'
  root_folder_request_id TEXT NOT NULL,     -- UUID v4 cho appProperties, phục hồi idempotent
  token_ciphertext TEXT NOT NULL, token_iv TEXT NOT NULL, token_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('provisioning','active','needs_reauth','disabled')),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX google_accounts_permission ON google_accounts(permission_id);
CREATE UNIQUE INDEX google_accounts_one_default ON google_accounts(is_default) WHERE is_default = 1;

CREATE TABLE google_oauth_client (           -- tối đa 1 hàng; env được ưu tiên nếu có
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL, secret_iv TEXT NOT NULL, secret_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE google_oauth_states (           -- phiên OAuth đang chờ, dùng một lần
  state_hash TEXT PRIMARY KEY NOT NULL,      -- SHA-256(state)
  nonce_hash TEXT NOT NULL,                  -- SHA-256(nonce trong cookie)
  verifier_ciphertext TEXT NOT NULL, verifier_iv TEXT NOT NULL, verifier_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

ALTER TABLE shares ADD COLUMN account_id TEXT REFERENCES google_accounts(id);                 -- NULL = env
ALTER TABLE share_creation_requests ADD COLUMN account_id TEXT REFERENCES google_accounts(id);
ALTER TABLE uploads ADD COLUMN account_id TEXT REFERENCES google_accounts(id);                -- ghi lúc tạo session
-- + uploads.folder_id nếu [XÁC MINH a] cho thấy chưa có; backfill từ shares.folder_id cho hàng cũ.
```

- `account_id IS NULL` = **tài khoản env** (id ảo `env`). Upload cũ trước v4 đều dùng env nên NULL là đúng, không cần backfill `account_id`.
- **Tài khoản mặc định:** hàng có `is_default = 1`; không có ⇒ env nếu env được cấu hình; không có cả hai ⇒ bắt buộc chọn khi tạo link. Tài khoản đầu tiên kết nối khi không có env tự thành mặc định.
- Mã hóa bằng `SessionCipher` cùng khóa hiện có, AAD riêng cho từng loại: `["google-account", id]`, `["google-oauth-client"]`, `["google-oauth-state", state_hash]`. Không tạo khóa env thứ hai.
- `db.ts`: mở rộng `schemaSql` và kiểm tra version thành 1–4. Migration chạy lại không đổi gì.
- Trước khi migrate trên host: sao lưu file SQLite (ghi vào `docs/deploy-cpanel.md`).

### 3.2 Registry adapter (`server/drive-registry.ts`)

```ts
interface DriveRegistry {
  forAccount(accountId: string | null): GoogleDriveAdapter;  // null = env
}
```

- **An toàn nhiều tiến trình:** mỗi lần gọi đọc hàng `google_accounts` (SQLite cục bộ, rẻ), cache adapter theo khóa `(accountId, updated_at)`; hàng đổi ⇒ tạo adapter mới. Không có `invalidate` riêng, không dựa vào trạng thái RAM giữa các tiến trình.
- Phân quyền theo `status`, kiểm tra ở tầng service, không ở registry:
  - `active`: dùng được mọi việc.
  - `disabled`: **không** tạo link mới, **không** tạo upload session mới (link trả `DRIVE_AUTH_UNAVAILABLE` cho sender); **vẫn** dùng cho `verifyFile`/`reconcile` của upload đã có session.
  - `needs_reauth`, `provisioning`: mọi việc trả `DRIVE_AUTH_UNAVAILABLE`.
- Chọn adapter: tạo session dùng `share.account_id` rồi ghi vào `upload.account_id`; `verifyFile`/`reconcile` dùng `upload.account_id` (và thư mục của upload), **không** tra qua share.
- Adapter nhận `invalid_grant`, `invalid_client` hoặc `unauthorized_client` ⇒ đặt `status = 'needs_reauth'`; lỗi trả ra vẫn là mã allowlist `DRIVE_AUTH_UNAVAILABLE`.
- `oauth_client_id` của tài khoản khác client hiện hành ⇒ coi là `needs_reauth` (refresh token gắn với client đã cấp nó).

### 3.3 OAuth client và kết nối tài khoản

**Client.** Cần OAuth client loại **Web application** (Desktop client không thêm được redirect URI công khai). Thứ tự ưu tiên: env `GOOGLE_WEB_CLIENT_ID` + `GOOGLE_WEB_CLIENT_SECRET` (cả hai) > hàng `google_oauth_client`. Không có ⇒ trang admin hiện hướng dẫn setup, app vẫn chạy như cũ.

Lưu client từ admin (`PUT /api/admin/google/client`):
- Nhận `{ clientId, clientSecret }` hoặc `{ json }` (nội dung file tải từ Google Cloud, dạng `{"web":{"client_id","client_secret","redirect_uris"}}`). Từ chối file `installed` (Desktop) bằng mã `OAUTH_CLIENT_NOT_WEB`.
- Bắt buộc `currentPassword` (so với `ADMIN_PASSWORD` bằng so sánh thời gian hằng) + CSRF + rate limit.
- Nếu JSON có `redirect_uris` mà không chứa redirect URI của app ⇒ vẫn lưu nhưng trả cảnh báo `REDIRECT_URI_MISSING`.
- Đổi sang client ID khác khi đã có tài khoản DB ⇒ UI cảnh báo trước “mọi tài khoản sẽ phải kết nối lại”; sau khi lưu, các tài khoản đó thành `needs_reauth`.
- Khi env đang cấu hình client thì endpoint trả `409 OAUTH_CLIENT_FROM_ENV` (UI hiện “đang dùng client từ env”).

**Redirect URI** cố định: `${APP_ORIGIN}/api/admin/google/callback`. **Scope duy nhất:** `https://www.googleapis.com/auth/drive.file`. Email/tên/quota lấy bằng `about.get` với `user(emailAddress,displayName,permissionId),storageQuota(limit,usage)`; không xin `openid/email`.

**Cùng Google Cloud project:** Web client phải tạo trong **cùng project** với Desktop client hiện có. `drive.file` cấp quyền theo app (project), nên cùng project thì app vẫn thấy thư mục env đã tạo, và kết nối lại cùng một tài khoản không mất quyền với thư mục cũ. **[live gate]**

Luồng:

1. `POST /api/admin/google/connect` (admin + CSRF + rate limit) → tạo `state` và `nonce` (32 byte ngẫu nhiên mỗi cái), PKCE `code_verifier`; lưu hàng `google_oauth_states` (TTL 10 phút, tối đa 5 hàng chưa hết hạn, dọn hàng hết hạn mỗi lần gọi); đặt cookie `__Host-gather_oauth=<nonce>` (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`); trả `{ authUrl }` với `access_type=offline`, `prompt=select_account consent`, `code_challenge_method=S256`, `include_granted_scopes=false`. Đã đủ 10 tài khoản ⇒ `409 ACCOUNT_LIMIT_REACHED`.
2. Trình duyệt sang Google, admin chọn tài khoản và đồng ý.
3. `GET /api/admin/google/callback?code&state` — **không dựa vào cookie admin**. Xóa hàng state theo `SHA-256(state)` trong **cùng câu lệnh** (`DELETE … RETURNING`, đảm bảo dùng một lần kể cả khi hai tiến trình nhận cùng request); yêu cầu hàng tồn tại, chưa hết hạn, `SHA-256(cookie nonce)` khớp. Sai bất kỳ điều nào ⇒ từ chối (chống login-CSRF). Luôn xóa cookie nonce.
4. Google trả `error=access_denied` ⇒ `OAUTH_DENIED`. Đổi `code` lấy token; scope trả về phải chứa `drive.file` và không có scope nào khác (thiếu ⇒ `SCOPE_NOT_GRANTED`, hướng dẫn tick ô quyền Drive); phải có `refresh_token`. Gọi `about.get`.
5. `permission_id` đã có ⇒ **cập nhật token và `oauth_client_id`**, đặt lại `active` nếu đang `needs_reauth`, giữ root folder. **Không revoke token cũ** (revoke một refresh token thu hồi cả grant, làm chết luôn token mới). Nếu mới ⇒ tạo hàng `provisioning`, cấp trước ID thư mục (`generateFileId`), tạo thư mục gốc, đánh dấu `active` (cùng kiểu phục hồi idempotent như `ShareCreationService`). Không giữ transaction SQLite mở qua lời gọi Google.
6. Kết thúc bằng `303` về `/admin?google=connected` hoặc `/admin?google=error&code=<ALLOWLIST>`; không đưa `code`/token vào URL. **[XÁC MINH c]** Nếu `/admin` bị server chặn theo cookie admin thì trả một trang HTML nhỏ, cùng origin, tự điều hướng sang `/admin` (điều hướng do trang cùng site khởi tạo nên cookie Strict được gửi); không cần nới CSP.

Thư mục gốc: tên “Gather Uploads”, ở My Drive (không có parent), tạo bằng method mới `GoogleDriveAdapter.createAppRootFolder(requestId)` có `appProperties` để tìm lại khi phục hồi. Không dùng `createFolder` hiện tại vì nó kiểm tra parent qua `checkFolderAccess`. **[live gate]**

### 3.4 Chuyển link sang tài khoản khác

`POST /api/admin/shares/:id/account` `{ accountId, requestId }` (admin + CSRF; `accountId` là id DB hoặc `"env"`):

1. Tài khoản đích phải `active` (env thì phải đang kết nối); trùng tài khoản hiện tại ⇒ trả kết quả hiện tại, không làm gì.
2. Tạo thư mục mới cho link dưới thư mục gốc của tài khoản đích (env: dưới `DRIVE_FOLDER_ID`), dùng lại cơ chế cấp trước ID + `appProperties` theo `requestId` để gọi lại an toàn. Gọi Google **ngoài** transaction.
3. Một transaction ngắn: cập nhật `shares.account_id` và `shares.folder_id`. Upload session tạo sau đó vào tài khoản mới; upload đã có giữ `account_id`/thư mục của nó.
4. Response admin trả link đã cập nhật. Không di chuyển, sửa hay xóa file nào trong Drive.

### 3.5 API admin

| Endpoint | Việc |
| --- | --- |
| `GET /api/admin/google/client` | `{ configured, source: 'env'\|'db'\|null, clientIdHint, redirectUri }` — `clientIdHint` chỉ gồm vài ký tự đầu, không bao giờ trả secret |
| `PUT /api/admin/google/client` | Lưu client (mục 3.3) |
| `GET /api/admin/google/accounts` | `id, email, displayName, status, isDefault, rootFolderId, shareCount, quota { limit, usage } \| null` + mục `env` nếu có cấu hình |
| `POST /api/admin/google/connect` | Bắt đầu OAuth |
| `GET /api/admin/google/callback` | Kết thúc OAuth (không cần cookie admin) |
| `POST /api/admin/google/accounts/:id/check` | Kiểm tra ngay: `checkFolderAccess` thư mục gốc + quota |
| `PATCH /api/admin/google/accounts/:id` | `{ disabled?: boolean, isDefault?: true }` — đặt mặc định bỏ mặc định cũ trong cùng transaction; không đặt mặc định cho tài khoản không `active` |
| `DELETE /api/admin/google/accounts/:id` | **409** nếu còn link hoặc upload chưa xong dùng tài khoản ⇒ khuyên “Tắt”/“Chuyển link”. Ngược lại revoke ở Google (best-effort) rồi xóa hàng; revoke thất bại vẫn xóa nhưng báo rõ |
| `POST /api/admin/shares` | Thêm `accountId?: string` (bỏ trống = mặc định; `"env"` = env); response admin thêm `accountId`, `accountEmail` |
| `POST /api/admin/shares/:id/account` | Chuyển link (mục 3.4) |

Mọi endpoint ghi đều cần admin + CSRF như router admin hiện có. Thêm kiểu vào `shared/contracts.ts`; DTO sender (`ShareDto`) **không** đổi. Quota lấy từ `about.get`, cache cùng `DriveStatusCache` (120 giây).

### 3.6 Giao diện (`web/`)

- **Setup (chưa có client):** thẻ “Kết nối Google Drive” với 4 bước:
  1. Mở Google Cloud Console, **cùng project** đang dùng (hoặc tạo mới nếu chưa có), bật Google Drive API.
  2. OAuth consent screen: External, scope `drive.file`, bấm **Publish app** sang Production (Testing: token hết hạn sau 7 ngày, phải thêm từng tài khoản làm test user).
  3. Tạo OAuth client “Web application”, dán redirect URI (ô chỉ đọc + nút Copy).
  4. Dán Client ID/Secret hoặc nội dung file JSON, nhập mật khẩu admin, Lưu.
- **Tài khoản Google:** danh sách (email, huy hiệu trạng thái, thanh dung lượng, sao “Mặc định”), nút Kết nối / Kiểm tra / Đặt mặc định / Tắt–Bật / Kết nối lại (khi `needs_reauth`) / Xóa; banner kết quả sau redirect (đọc `?google=` rồi xóa khỏi URL bằng `history.replaceState`).
- **Tạo link:** ô chọn tài khoản (email + dung lượng trống, chọn sẵn mặc định), chỉ hiện khi có từ 2 tài khoản dùng được.
- **Danh sách link:** hiện email tài khoản; hành động “Chuyển tài khoản” mở hộp xác nhận ghi rõ “File đã nhận vẫn ở <email cũ>; file mới sẽ vào <email mới>”.
- Theo thiết kế hiện có (`web/admin-v2.css`, `docs/design/gather-redesign`), font tự host, CSP không đổi, dùng được bằng bàn phím, có nhãn cho trình đọc màn hình.

### 3.7 Tương thích ngược và khởi động

- Env cũ hợp lệ ⇒ tài khoản `env` hoạt động như hiện nay. `DRIVE_FOLDER_ID` + `GOOGLE_*` trở thành **tùy chọn**; không có env và chưa có tài khoản DB ⇒ app vẫn khởi động để admin đăng nhập và setup.
- `/health/ready`: sẵn sàng khi có ít nhất một tài khoản kiểm tra “connected” trong 120 giây, hoặc chưa có tài khoản nào (đang setup). Giữ cách tính hiện tại cho tài khoản env.
- Rollback: `db.ts` bản cũ từ chối schema 4 ⇒ rollback = khôi phục bản sao lưu SQLite trước nâng cấp.

## 4. Bảo mật

1. Refresh token, client secret, PKCE verifier: AES-256-GCM với AAD riêng; không có trong DTO, log, thông báo lỗi, `Error.message` hay URL. Lỗi chỉ dùng mã allowlist như `GoogleConnectError` hiện có.
2. OAuth: `state` + nonce cookie Lax + PKCE S256; lưu hash trong SQLite, dùng một lần (xóa nguyên tử), TTL 10 phút, tối đa 5 phiên chờ, rate limit `connect`.
3. Chỉ chấp nhận đúng scope `drive.file`.
4. Callback chỉ tin `state`; redirect cố định về `/admin`.
5. Tối đa 10 tài khoản.
6. Đổi OAuth client cần nhập lại mật khẩu admin; secret không bao giờ trả về.
7. Xóa tài khoản: revoke tại `https://oauth2.googleapis.com/revoke` rồi xóa hàng. Kết nối lại: **không** revoke.
8. Đổi `UPLOAD_URL_ENCRYPTION_KEY` ⇒ không giải mã được token/secret ⇒ tài khoản `needs_reauth`, phải dán lại client; ghi vào tài liệu vận hành.

## 5. Lệnh, cấu trúc, phong cách, kiểm thử

**Lệnh** (không đổi): `npm run typecheck` · `npm run lint` (oxlint, `--deny-warnings`) · `npm test` (Vitest) · `npm run test:e2e` (Playwright) · `npm run build`. Tất cả phải xanh trước khi giao. `npm run test:live` chỉ chạy ở live gate do chủ Drive duyệt.

**Cấu trúc file mới/sửa**

```
server/schema-v4.sql            (mới)  migration 4
server/google-accounts-store.ts (mới)  CRUD tài khoản, client, state + mã hóa
server/google-oauth.ts          (mới)  state/PKCE, đổi code, about.get
server/drive-registry.ts        (mới)  adapter theo tài khoản
server/google-accounts.ts       (mới)  router admin
server/{main,db,uploads,reconcile,drive-status,share-creation*,google,upload-store}.ts  (sửa)
shared/contracts.ts             (sửa)  kiểu tài khoản, client, accountId
web/GoogleAccounts.tsx          (mới)  setup + panel tài khoản; AdminDashboard/api.ts (sửa)
docs/google-setup.md, docs/operations.md, docs/deploy-cpanel.md, README.md  (cập nhật, song ngữ VI/EN)
```

Deploy cPanel: `schema-v4.sql` phải được upload vào `gather/server/` như ba file schema cũ.

**Phong cách:** TypeScript strict, ESM, **không thêm dependency** (dùng `fetch`, `node:crypto`), mã lỗi viết hoa trong allowlist, comment giải thích “vì sao”, không log giá trị bí mật.

**Kiểm thử** (mỗi mục có test trước khi tính là xong)

- Migration: DB v3 có dữ liệu → v4, link/upload cũ nguyên vẹn, `account_id` NULL; chạy lại không đổi.
- Store/cipher: mã hóa khứ hồi; sai AAD/khóa ⇒ lỗi; DTO không chứa token/secret (kiểu `security-boundaries`).
- Client config: env ưu tiên hơn DB; thiếu/sai mật khẩu ⇒ 401/403; JSON Desktop ⇒ `OAUTH_CLIENT_NOT_WEB`; thiếu redirect URI ⇒ cảnh báo; đổi client ID ⇒ tài khoản DB thành `needs_reauth`.
- OAuth (fetch giả): state sai/hết hạn/dùng lại/thiếu hoặc sai nonce ⇒ từ chối; hai callback cùng state ⇒ chỉ một thành công; `access_denied`; thiếu `refresh_token`; scope sai; kết nối lại cùng `permission_id` (không gọi revoke); sập giữa chừng khi tạo thư mục gốc rồi gọi lại; đủ 10 tài khoản.
- Registry: hai tài khoản song song dùng đúng credential; hàng đổi `updated_at` ⇒ adapter mới; `invalid_grant` ⇒ `needs_reauth`; `disabled` chặn session mới nhưng cho verify/reconcile.
- Upload/reconcile: upload của tài khoản B không bao giờ dùng adapter A; idempotency tạo link tính cả `accountId`.
- Chuyển link: upload cũ vẫn verify/reconcile ở tài khoản cũ; upload mới vào tài khoản mới; gọi lại cùng `requestId` không tạo thư mục thứ hai; đích không `active` ⇒ từ chối.
- Mặc định: chỉ một mặc định; tài khoản đầu tiên tự thành mặc định khi không có env; tạo link không gửi `accountId` dùng mặc định.
- API/UI: CSRF, quyền admin, 409 khi xóa tài khoản còn link, ô chọn tài khoản, hộp xác nhận chuyển link, banner redirect, hướng dẫn setup khi chưa có client.
- E2E: đường đi hiện tại (env, một tài khoản) không đổi hành vi.
- **Live gate (thủ công, chủ Drive duyệt):** trên origin thật, dán Web client, kết nối ≥2 tài khoản, upload một file qua mỗi tài khoản, chuyển một link rồi upload tiếp; xác nhận `createAppRootFolder` và `about.get` dưới `drive.file`, redirect URI, cookie Lax qua điều hướng từ Google, và việc thấy thư mục env khi Web client cùng project.

## 6. Ranh giới

**Luôn làm:** sao lưu SQLite trước migration; mã hóa token/secret; dùng mã lỗi allowlist; thêm test trước khi giao; cập nhật tài liệu VI/EN; giữ đường đi một-tài-khoản-từ-env chạy được.

**Hỏi trước:** thêm dependency; đổi scope Google; thay đổi CSP hay cookie admin; chạy live gate hay thao tác trên Google Cloud Console/cPanel thật; bỏ hẳn biến env cũ; commit/push.

**Không bao giờ:** ghi token/secret vào log/URL/DTO/Git/`VITE_*`; dùng scope `drive` đầy đủ; để người gửi chọn tài khoản hay thư mục; giữ transaction SQLite mở qua lời gọi Google; sửa/di chuyển/xóa file người dùng trong Drive; commit `deploy-bundle/` hoặc `.env*`.

## 7. Lộ trình (mỗi giai đoạn tự chạy được, deploy riêng được)

| GĐ | Nội dung | Kết quả quan sát được |
| --- | --- | --- |
| 1 | Migration 4, store + cipher, `DriveRegistry` (chỉ env), `upload.account_id`/thư mục của upload, verify/reconcile theo upload | Không đổi hành vi; test cũ xanh; test mới cho migration/registry |
| 2 | Client config (env/DB), `google-oauth`, state trong SQLite, `createAppRootFolder`, router tài khoản | Setup client và kết nối tài khoản qua API (fetch giả) |
| 3 | `accountId` khi tạo link, mặc định, chuyển link, trạng thái/quota theo tài khoản, readiness, `needs_reauth`/`disabled` | Link mới và link đã chuyển lưu vào đúng Drive |
| 4 | UI setup + tài khoản + chuyển link, tài liệu song ngữ, hướng dẫn Web client | Admin tự setup và quản lý tài khoản bằng giao diện |

## 8. Quyết định (2026-11-06)

| Câu hỏi | Quyết định |
| --- | --- |
| Chuyển link sang tài khoản khác | **Có**, cho upload sau; file cũ ở nguyên (mục 3.4) |
| Nhập OAuth client ở đâu | **Trong trang admin**, lưu mã hóa; env vẫn được ưu tiên (mục 3.3) |
| Folder ID thủ công cho tài khoản DB | **Ẩn** (v1), dùng thư mục gốc tự tạo |
| Tài khoản `disabled`/`needs_reauth` | Link trả lỗi cho sender, **không** tự rơi sang tài khoản khác |
| Số tài khoản tối đa | 10 |

Còn chờ chủ dự án (làm ở live gate, không chặn code): tạo Web client trong cùng project, Publish consent screen sang Production, xác nhận các mục **[live gate]**.

## 9. Đính chính sau khi xác minh code (rev 3, 2026-11-06)

Kết quả [XÁC MINH] và quyết định điều phối; **ưu tiên hơn các mục trên nếu mâu thuẫn**.

| Điểm | Kết quả | Thay đổi so với rev 2 |
| --- | --- | --- |
| (a) `uploads.folder_id` | Chưa có; `metadata()` lấy `share.folder_id` lúc verify (`server/uploads.ts:66-70`, `server/google.ts:300-309`) | `uploads.folder_id` **bắt buộc**, backfill từ share; snapshot account + folder trong cùng transaction tạo upload, đọc share mới nhất trong transaction đó |
| (b) RAM giữa tiến trình | Session admin/sender và rate limit đang ở RAM (`server/auth.ts`, `server/security.ts`) | **Giữ nguyên** (ngoài phạm vi). Chỉ state của tính năng mới nằm trong SQLite. Tài liệu ghi: Gather giả định một tiến trình Node |
| (c) `/admin` | SPA tĩnh, không chặn theo cookie (`server/app.ts:70-73`) | Callback trả `303` thẳng về `/admin`. Nhưng `originGuard` toàn cục chặn `Sec-Fetch-Site: cross-site` ⇒ mount **đúng** `GET /api/admin/google/callback` trước `originGuard`, không nới guard cho route khác |
| (d) Idempotency tạo link | Đúng: cấp trước ID + `appProperties`, phục hồi theo ID đã lưu | Thư mục gốc dùng cùng pattern: `root_folder_id` lưu ID cấp trước **ngay khi** `provisioning`; không có cột lease |
| `PUT` | `server/app.ts:57-59` chỉ nhận body cho POST/PATCH/DELETE | Mở riêng `PUT /api/admin/google/client` |
| `SessionCipher` | Hardcode AAD của upload URL | Tách primitive mã hóa dùng chung, giữ nguyên AAD cũ để URL đã cấp vẫn giải mã được |
| Chuyển link (3.4) | — | Body `{ accountId, expectedAccountId }` thay cho `requestId`; tài khoản hiện tại ≠ expected ⇒ `409 SHARE_ACCOUNT_CHANGED`; cập nhật share bằng CAS. Crash giữa chừng để lại một thư mục rỗng (chấp nhận) |
| Xóa tài khoản (3.5) | FK từ upload đã hoàn tất chặn xóa vật lý | **Xóa mềm:** status `deleted`, purge token, giữ hàng cho lịch sử; vẫn 409 nếu còn link hoặc upload dở. Kết nối lại cùng tài khoản thì hồi sinh hàng cũ |
| Đóng gói | `Dockerfile` copy từng file SQL | Thêm `schema-v4.sql` vào Dockerfile và test image |
