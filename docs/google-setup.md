# Google Drive API & OAuth Setup Guide / Hướng dẫn cài đặt Google Drive API

[Tiếng Việt](#hướng-dẫn-từng-bước-tiếng-việt) · [English](#step-by-step-instructions-english)

## Nguyên tắc / Rules

- **My Drive của chính chủ / Owner's My Drive:** OAuth phải dùng tài khoản sở hữu thư mục đích. Backend kiểm tra owner, loại thư mục, trạng thái chưa xóa và `canAddChildren`; chỉ có quyền Editor là chưa đủ. Shared Drives và Service Account không được hỗ trợ trong luồng My Drive này. Chia sẻ folder cho Service Account không cấp quota/ownership cá nhân. / OAuth must use the destination folder's owner account. The backend checks ownership, folder type, non-trashed state, and `canAddChildren`; Editor access is insufficient. Shared Drives and Service Account credentials are not supported for this My Drive flow; sharing a folder with a Service Account does not provide personal quota/ownership.
- **Quyền tối thiểu / Least privilege:** Chỉ dùng `https://www.googleapis.com/auth/drive.file`. Folder ID không phải permission; mở folder trên drive.google.com cũng không cấp quyền cho app. Không nhập token/client của rclone hoặc tự đổi sang scope toàn quyền `drive`. / Use only `https://www.googleapis.com/auth/drive.file`. A Folder ID is not permission, and opening a folder on drive.google.com does not authorize the app. Do not import rclone tokens/clients or silently switch to the full `drive` scope.
- **Hai gate riêng / Two separate gates:** Helper và bootstrap kiểm tra metadata/quyền phía server. Chúng không chứng minh browser PUT, CORS, chunk recovery hoặc upload hoàn tất. Cần browser/live gate từ origin thực tế trước rollout. / The helper and bootstrap check server-side metadata/access. They do not prove browser PUT, CORS, chunk recovery, or completed uploads. Run an approved browser/live gate from the actual origin before rollout.
- **Bí mật / Secrets:** JSON client, refresh token, `.env`, `.env.google-setup` và URL phiên upload phải được giữ kín; không đưa vào chat, Git, `VITE_*`, build args, log, HAR hoặc ảnh chụp. Mọi ID/path trong ví dụ dưới đây là placeholder. / Keep client JSON, refresh tokens, `.env`, `.env.google-setup`, and upload-session URLs private; never put them in chat, Git, `VITE_*`, build args, logs, HAR files, or screenshots. IDs/paths below are placeholders.

## Hướng dẫn từng bước (Tiếng Việt)

Các lệnh consent/tạo folder dưới đây dành cho operator chạy **cục bộ sau khi chủ Drive đồng ý**. Không chạy helper trên server công khai hoặc qua Cloudflare Tunnel.

### 1. Chuẩn bị Google Cloud và consent

1. Mở [Google Cloud Console](https://console.cloud.google.com/), tạo/chọn project riêng cho uploader và bật **Google Drive API** trong **APIs & Services → Library**.
2. Cấu hình **OAuth consent screen** (giao diện Console có thể hiển thị Google Auth Platform): tên app, email hỗ trợ/liên hệ và scope `https://www.googleapis.com/auth/drive.file`.
3. Chọn audience phù hợp: **Internal** chỉ dành cho tổ chức Google Workspace đủ điều kiện; tài khoản Gmail cá nhân dùng **External**. Nếu External đang **Testing**, thêm tài khoản chủ My Drive vào test users.
4. Với External Testing và Drive scope, refresh token có thể hết hạn sau **7 ngày**. Trước khi vận hành lâu dài, kiểm tra yêu cầu publishing/verification hiện hành của Google. Internal/Production **không bảo đảm token vĩnh viễn**: người dùng, chính sách hoặc giới hạn của Google vẫn có thể thu hồi/làm token hết hiệu lực.
5. Khi consent, kiểm tra đúng tài khoản, project và quyền yêu cầu. Không mặc định bỏ qua cảnh báo app chưa được xác minh; dừng để kiểm tra cấu hình/chính sách nếu có cảnh báo ngoài dự kiến.

### 2. Chọn đúng loại OAuth client

| Luồng | Loại client và callback | Giới hạn |
| --- | --- | --- |
| **Helper local được hỗ trợ**: `tools/google-connect.ts` | Tạo **OAuth client ID → Desktop app**, tải JSON chứa khóa `installed` và giữ ngoài repo ở nơi riêng tư. Helper dùng `http://127.0.0.1:<temporary-port>/oauth2callback`. | Không dùng Web client JSON; không thêm callback production hoặc Playground cho Desktop helper. |
| **Web client / OAuth 2.0 Playground** (thủ công, không thay helper) | Web client dùng redirect URI được đăng ký chính xác; Playground dùng `https://developers.google.com/oauthplayground` với **Use your own OAuth credentials**. | JSON chứa khóa `web` bị helper từ chối. Consent trong Playground không tự cấp quyền vào folder cũ với `drive.file`; không dùng token của client mặc định của Playground hay rclone cho uploader. |

Repo chưa có Google Picker. Nếu bắt buộc dùng folder cũ chưa được app cấp quyền, **dừng và yêu cầu một task Picker riêng** cùng Google Cloud project/app; không sửa scope để vượt qua gate. Không tự tạo callback trên domain công khai để thay callback Desktop.

### 3. Chạy Desktop helper và chọn folder

Từ thư mục gốc repo, chọn **một** trong hai chế độ. Thay path/name/ID placeholder bằng giá trị operator đã duyệt; không truyền client secret hay token trên command line.

**Folder mới — chỉ chạy khi đã đồng ý tạo folder:**

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --create-folder "<approved-folder-name>" --confirm-create
```

Helper mở browser trên máy operator, yêu cầu `access_type=offline` và `prompt=consent`, dùng PKCE S256/state một lần và timeout 5 phút. Đăng nhập bằng chủ My Drive. Sau consent, helper tạo folder bằng chính app, kiểm tra ownership/quyền thêm file rồi ghi cấu hình. Thiếu `refresh_token` hoặc scope không đúng sẽ làm helper thất bại, không ghi output.

**Folder có sẵn — chỉ nếu đã thuộc chủ OAuth và được cùng app cấp quyền:**

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --folder-id "<owned-and-app-authorized-folder-id>"
```

Chế độ `--folder-id` không tạo folder hay cấp quyền mới cho folder; nó vẫn chạy OAuth và kiểm tra quyền trước khi ghi output. Không kết hợp `--folder-id` với `--create-folder` hoặc `--confirm-create`. Không tạo folder bằng giao diện Drive rồi giả định `drive.file` sẽ nhìn thấy nó.

**Output và chạy lại:**

- Khi thành công, helper ghi duy nhất `.env.google-setup` ở root repo, quyền `0600`, gồm `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `DRIVE_FOLDER_ID`; không lưu access token. File được `.gitignore` bỏ qua.
- Helper dùng exclusive create: không ghi đè file có sẵn, symlink hoặc `.env`. Kiểm tra và cất output cũ trong kho bí mật riêng trước lần chạy được duyệt tiếp theo. Không chạy lại mù, nhất là chế độ tạo folder.
- Dùng editor/secret-store UI riêng tư để nhập bốn giá trị vào `.env` hoặc runtime secret store. `.env.google-setup` **không được runtime tự nạp**; không in nội dung file ra terminal/chat/CI. Hoàn thiện các secret khác theo [README](../README.md#tiếng-việt).
- Nếu báo `SETUP_FOLDER_CREATED_REQUIRES_REVIEW` hoặc `SETUP_CREATE_OUTCOME_REQUIRES_REVIEW`, folder đã được tạo hoặc kết quả tạo chưa chắc chắn. Kiểm tra My Drive/output trước khi thử lại để tránh trùng; helper không tự xóa hay retry create.
- Nếu browser không mở, helper dừng và không in consent URL. Chạy trong môi trường desktop có browser đáng tin cậy; không chuyển callback ra tunnel/server công khai. Không chia sẻ callback URL có code/state.

### 4. Cấu hình origin và kiểm tra chỉ đọc

`.env` phải có đủ cấu hình runtime trong [README](../README.md#tiếng-việt), không chỉ bốn giá trị Google. Chọn `APP_ORIGIN` theo nơi browser thực sự mở:

| Cách chạy | `APP_ORIGIN` | Lệnh |
| --- | --- | --- |
| Dev Vite + API | `http://127.0.0.1:5173` | `npm run dev` |
| Bản build local, port mặc định | `http://127.0.0.1:3000` | `npm run build`, rồi `npm start` |
| Cloudflare Tunnel / public HTTPS | Origin HTTPS thực tế, ví dụ `https://uploader.example.com` | Bản build qua cùng một tunnel cho frontend và API; xem bước 6 |

Origin phải chính xác scheme/host/port, không path, query, fragment, userinfo hoặc dấu `/` cuối. HTTP chỉ cho `localhost`, `127.0.0.1`, `[::1]`; public phải HTTPS. Không nới CORS/CSRF/CSP hoặc bỏ cookie `Secure` để chữa sai origin.

Sau khi merge cấu hình, chạy:

```bash
npx tsx tools/google-bootstrap.ts
```

Thành công có thông báo:

```text
Drive folder ownership and write-access check passed; browser/live gate still required.
```

Bootstrap chỉ đọc metadata/quyền của `DRIVE_FOLDER_ID`; không consent, tạo file hay thử PUT từ browser. Server cũng dùng folder này cho readiness tại `/health/ready`; `/health/live` chỉ chứng minh process đang đáp ứng. Sau khi đổi env cần khởi động lại process.

### 5. Admin cấu hình Folder ID cho từng link

1. Lấy ID từ `DRIVE_FOLDER_ID` trong output helper bằng editor riêng tư. Có thể lấy từ URL của **folder đã được cùng app cấp quyền**, dạng `https://drive.google.com/drive/folders/<authorized-folder-id>`; URL không phải bằng chứng về quyền.
2. Mở `<APP_ORIGIN>/admin`, đăng nhập bằng `ADMIN_PASSWORD`. Trong form **Tạo link mới**, nhập tên và trường **Google Drive Folder ID / URL** bằng ID hoặc URL HTTPS của folder; thêm PIN tùy chọn (ít nhất 4 ký tự) và hạn mức mỗi file.
3. Chọn **Tạo link chia sẻ**. Backend kiểm tra folder trước khi tạo link. Mỗi link lưu đích riêng; `DRIVE_FOLDER_ID` là folder kiểm tra readiness, **không tự điền form và không ép mọi link dùng chung đích**. Đổi env không chuyển đích của link đã tạo. Người gửi không được chọn folder.
4. Muốn một folder mới khác, chạy lại helper có phê duyệt bằng **cùng Desktop client và chủ OAuth**, sau khi xử lý an toàn output cũ. Giữ runtime credentials đồng bộ nếu nhận refresh token mới; mọi folder dùng cho link đều phải qua gate.
5. Sao chép link `/s/<slug>` từ origin đang dùng. Sau khi được phép tạo live files, kiểm tra ảnh nhỏ rồi video được duyệt: upload, pause/resume/retry, chunk `308`/`Range`/status query và hoàn tất được backend xác minh; kiểm tra đúng folder và owner. Không lưu HAR/log có token/capability; không tự xóa file thử khi chưa có quyền cleanup.

### 6. Chạy local qua Cloudflare Tunnel

Dùng **bản build**, không expose Vite dev server. Operator cần có `cloudflared` riêng; nó không phải dependency của uploader. Đây là cách thử HTTPS có giám sát, không thay thế host persistent production.

1. Đặt `PORT=3000`, `APP_ORIGIN=http://127.0.0.1:3000`, build rồi chạy ở terminal thứ nhất:

   ```bash
   npm run build
   npm start
   ```

2. Ở terminal thứ hai, nếu đã cài `cloudflared`, mở Quick Tunnel:

   ```bash
   cloudflared tunnel --url http://127.0.0.1:3000
   ```

3. Lấy origin HTTPS do tunnel cấp (dạng `https://<assigned-host>.trycloudflare.com`), ghi chính xác vào `APP_ORIGIN` trong `.env`, rồi dừng/khởi động lại `npm start` trong terminal thứ nhất. Giữ tunnel chạy; không đổi OAuth callback Desktop. Với named tunnel, route hostname HTTPS đã cấu hình tới cùng upstream `http://127.0.0.1:3000` và dùng hostname đó làm `APP_ORIGIN`.
4. Chỉ mở `<tunnel-origin>/admin` và link `/s/<slug>` cùng origin đó. Origin loopback cũ sẽ không được API chấp nhận cho yêu cầu thay đổi dữ liệu khi app dùng tunnel origin. Đăng nhập lại và sao chép link từ trang tunnel; không gửi link loopback cho nhóm.
5. Giữ nguyên `Origin`, cookies/`Set-Cookie`, `Cache-Control: no-store` và security headers; không cấu hình cache cho API, không dùng wildcard CORS. Tunnel chuyển frontend/API/health đến cùng process; **bytes file vẫn đi trực tiếp từ browser tới Google**, không qua tunnel/backend. Kiểm tra browser/live gate lại từ HTTPS origin này; chỉ đổi `APP_ORIGIN` không bảo đảm Google CORS hoạt động.
6. Quick Tunnel có thể đổi hostname khi chạy lại: cập nhật env, restart, đăng nhập và chia sẻ lại link từ origin mới. Máy local/app/tunnel phải tiếp tục chạy để link hoạt động. Dùng hostname ổn định, TLS và disk persistent/single instance cho vận hành lâu dài; xem [operations](operations.md).

## Step-by-Step Instructions (English)

The consent/folder-creation commands below are for an operator to run **locally after the Drive owner approves**. Never publish the helper callback through a server or Cloudflare Tunnel.

### 1. Prepare Google Cloud and consent

1. Open [Google Cloud Console](https://console.cloud.google.com/), create/select a dedicated uploader project, and enable **Google Drive API** under **APIs & Services → Library**.
2. Configure the **OAuth consent screen** (the Console may show Google Auth Platform): app name, support/contact email, and `https://www.googleapis.com/auth/drive.file` scope.
3. Choose the appropriate audience: **Internal** is only available to eligible Google Workspace organizations; personal Gmail accounts use **External**. For External **Testing**, add the My Drive owner as a test user.
4. External Testing with Drive scope may issue refresh tokens that expire after **7 days**. Review Google's current publishing/verification requirements before long-term operation. Internal/Production **does not make tokens permanent**: users, policies, or Google limits can still revoke/invalidate them.
5. Check the account, project, and requested permissions at consent. Do not routinely bypass unverified-app warnings; stop and review unexpected warnings against your configuration/policy.

### 2. Select the correct OAuth client type

| Flow | Client type and callback | Limits |
| --- | --- | --- |
| **Supported local helper**: `tools/google-connect.ts` | Create **OAuth client ID → Desktop app**, download JSON containing the `installed` key, and store it privately outside the repo. The helper uses `http://127.0.0.1:<temporary-port>/oauth2callback`. | Do not use Web client JSON or configure production/Playground callbacks for the Desktop helper. |
| **Web client / OAuth 2.0 Playground** (manual, not a helper replacement) | A Web client uses its exact registered redirect URI; Playground uses `https://developers.google.com/oauthplayground` with **Use your own OAuth credentials**. | The helper rejects JSON containing `web`. Playground consent alone does not authorize an old folder under `drive.file`; do not use the default Playground or rclone client's token for the uploader. |

There is no Google Picker flow in this repo. If an existing folder has not been authorized for this app, **stop and request a separate Picker task** under the same Google Cloud project/app; do not widen the scope to bypass the gate. Do not replace the Desktop callback with a public-domain callback.

### 3. Run the Desktop helper and choose a folder

From the repo root, select **one** mode. Replace the path/name/ID placeholders with approved operator values; never put client secrets or tokens on the command line.

**New folder — only after approving folder creation:**

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --create-folder "<approved-folder-name>" --confirm-create
```

The helper opens the operator's browser, requests `access_type=offline` and `prompt=consent`, and uses PKCE S256/single-use state with a five-minute timeout. Sign in as the My Drive owner. After consent, it creates the folder through this app, checks ownership/write access, then writes configuration. A missing `refresh_token` or unexpected scope fails setup without writing output.

**Existing folder — only if owned by the OAuth user and already authorized for the same app:**

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --folder-id "<owned-and-app-authorized-folder-id>"
```

`--folder-id` does not create or grant new access to a folder; it still performs OAuth and checks access before writing output. Do not combine it with `--create-folder` or `--confirm-create`. Creating a folder in the Drive UI does not automatically make it accessible through `drive.file`.

**Output and reruns:**

- Success writes only `.env.google-setup` at the repo root with mode `0600`, containing `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, and `DRIVE_FOLDER_ID`; no access token is saved. `.gitignore` excludes the file.
- Exclusive creation refuses existing files/symlinks and never overwrites `.env`. Review and securely archive existing output in a private secret store before another approved run. Do not blindly rerun, especially in folder-creation mode.
- Use a private editor/secret-store UI to merge these four values into `.env` or runtime secrets. The runtime **does not automatically load `.env.google-setup`**. Do not print it to a terminal/chat/CI; complete the other secrets described in [README](../README.md#english).
- `SETUP_FOLDER_CREATED_REQUIRES_REVIEW` or `SETUP_CREATE_OUTCOME_REQUIRES_REVIEW` means a folder was created or creation is uncertain. Inspect My Drive/output before retrying to avoid duplicates; the helper does not automatically delete or retry creation.
- If browser launch fails, the helper stops without printing a consent URL. Use a trusted desktop browser environment; do not move the callback to a public server/tunnel or share callback URLs containing code/state.

### 4. Configure the origin and run the read-only check

Provide all runtime configuration in [README](../README.md#english), not only the four Google values. Set `APP_ORIGIN` to the origin actually opened in the browser:

| Run mode | `APP_ORIGIN` | Command |
| --- | --- | --- |
| Vite + API development | `http://127.0.0.1:5173` | `npm run dev` |
| Local build, default port | `http://127.0.0.1:3000` | `npm run build`, then `npm start` |
| Cloudflare Tunnel / public HTTPS | Actual HTTPS origin, e.g. `https://uploader.example.com` | Built frontend and API through one tunnel; see step 6 |

Use the exact scheme/host/port, without a path, query, fragment, userinfo, or trailing slash. HTTP is only accepted for `localhost`, `127.0.0.1`, and `[::1]`; public origins require HTTPS. Never loosen CORS/CSRF/CSP or remove cookie `Secure` to work around an origin mismatch.

After merging configuration, run:

```bash
npx tsx tools/google-bootstrap.ts
```

Success prints:

```text
Drive folder ownership and write-access check passed; browser/live gate still required.
```

Bootstrap only reads metadata/access for `DRIVE_FOLDER_ID`; it does not perform consent, create files, or test browser PUT. The server also uses this folder for `/health/ready`; `/health/live` only shows that the process responds. Restart the process after changing environment values.

### 5. Configure the Admin Folder ID for each link

1. Read `DRIVE_FOLDER_ID` from the helper output in a private editor. Alternatively, extract it from an **already app-authorized folder's** URL: `https://drive.google.com/drive/folders/<authorized-folder-id>`. The URL is not proof of permission.
2. Open `<APP_ORIGIN>/admin` and sign in with `ADMIN_PASSWORD`. In **Tạo link mới**, enter the title and **Google Drive Folder ID / URL** as an ID or HTTPS folder URL; optionally add a PIN (at least four characters) and set the per-file limit.
3. Select **Tạo link chia sẻ**. The backend checks the folder before creating the share. Each link stores its own destination; `DRIVE_FOLDER_ID` is the readiness folder, **not an automatic form default or a forced destination for every link**. Changing the environment does not retarget existing links. Senders cannot select folders.
4. For another new folder, run the approved helper again with the **same Desktop client and OAuth owner**, after securely handling old output. Keep runtime credentials consistent if a new refresh token is issued; every link's folder must pass the gate.
5. Copy `/s/<slug>` from the active origin. Once live-file creation is approved, test a small image and an approved video: upload, pause/resume/retry, chunk `308`/`Range`/status query, and backend-verified completion; confirm the destination and owner. Do not record HAR/logs with tokens/capabilities or delete test files without cleanup approval.

### 6. Run locally through Cloudflare Tunnel

Use the **built app**, not an exposed Vite dev server. The operator needs `cloudflared` separately; it is not an uploader dependency. This is a supervised HTTPS test setup, not a replacement for persistent production hosting.

1. Set `PORT=3000`, `APP_ORIGIN=http://127.0.0.1:3000`, then build and start in the first terminal:

   ```bash
   npm run build
   npm start
   ```

2. In a second terminal, if `cloudflared` is already installed, start a Quick Tunnel:

   ```bash
   cloudflared tunnel --url http://127.0.0.1:3000
   ```

3. Copy its actual HTTPS origin (shaped like `https://<assigned-host>.trycloudflare.com`) into `.env` as `APP_ORIGIN`. Stop/restart `npm start` in the first terminal while keeping the tunnel running. Do not change the Desktop OAuth callback. For a named tunnel, route the configured HTTPS hostname to the same upstream `http://127.0.0.1:3000` and use that hostname as `APP_ORIGIN`.
4. Use only `<tunnel-origin>/admin` and `/s/<slug>` at that same origin. The old loopback origin will not be accepted for state-changing API calls while the app uses the tunnel origin. Sign in again and copy links from the tunneled page; do not send loopback links to the team.
5. Preserve `Origin`, cookies/`Set-Cookie`, `Cache-Control: no-store`, and security headers; do not enable API caching or wildcard CORS. The tunnel forwards frontend/API/health to one process; **file bytes still go directly from browser to Google**, not through the tunnel/backend. Repeat the browser/live gate from this HTTPS origin; changing `APP_ORIGIN` alone does not prove Google CORS works.
6. A Quick Tunnel may get a new hostname on restart: update the environment, restart, sign in, and redistribute links from the new origin. The local machine/app/tunnel must stay running. For ongoing operation, use a stable hostname, TLS, and persistent disk/single instance; see [operations](operations.md).

## Xử lý sự cố / Troubleshooting

| Mã / Symptom | Xử lý (Tiếng Việt) | Action (English) |
| --- | --- | --- |
| `INVALID_CLIENT` / `INVALID_OPTIONS` | Dùng JSON Desktop `installed`; kiểm tra `--client-json` và đúng một chế độ folder. Tạo mới bắt buộc `--confirm-create`. | Use Desktop `installed` JSON; check `--client-json` and exactly one folder mode. Creation requires `--confirm-create`. |
| `OAUTH_BROWSER_FAILED` / `OAUTH_TIMEOUT` / `OAUTH_DENIED` | Kiểm tra browser/tài khoản/consent, rồi chạy lại local sau khi xem xét; không chia sẻ callback URL. | Review browser/account/consent and restart locally; do not share callback URLs. |
| `OAUTH_TOKEN_INVALID` | Không có refresh token hoặc token response không đúng; kiểm tra client/consent/scope. Không chuyển token rclone vào app. | Missing refresh token or unexpected token response; review client/consent/scope. Do not import rclone credentials. |
| `SETUP_WRITE_FAILED` / `SETUP_*_REQUIRES_REVIEW` | Kiểm tra output có sẵn/quyền file và Drive trước khi chạy lại; không tự xóa folder. | Inspect existing output/permissions and Drive before retrying; do not automatically delete folders. |
| Bootstrap `INVALID_FOLDER` / `DRIVE_UNAVAILABLE`; helper `GOOGLE_REQUEST_FAILED` | Kiểm tra đúng owner My Drive, folder chưa xóa, cùng app có quyền `drive.file`, Drive API và mạng/quota. Folder cũ ngoài app cần task Picker riêng. | Check My Drive owner, non-trashed folder, same-app `drive.file` access, Drive API, and network/quota. Old folders outside app access need a separate Picker task. |
| `DRIVE_AUTH_UNAVAILABLE` / `invalid_grant` upstream | Token có thể hết hạn/revoke, không chỉ do Testing 7 ngày. Kiểm tra consent status và cấp lại có giám sát; cập nhật runtime credentials rồi restart. | Tokens can expire/be revoked beyond the Testing seven-day case. Review consent status, reauthorize under supervision, update runtime credentials, and restart. |
| `FORBIDDEN_ORIGIN` / login lỗi sau đổi tunnel | Đối chiếu exact `APP_ORIGIN`, restart app, mở đúng hostname và đăng nhập lại. Không dùng origin cũ hoặc bỏ cookie `Secure`. | Check exact `APP_ORIGIN`, restart, browse the correct hostname, and sign in again. Do not use the old origin or remove cookie `Secure`. |
| Browser PUT/CORS hoặc `Range` không hoạt động | Dừng rollout; kiểm tra request/response Google đã được che capability. Không coi bootstrap, Console origin hay tunnel là bằng chứng CORS. | Stop rollout and inspect Google requests/responses with capabilities redacted. Bootstrap, Console origin settings, and the tunnel do not prove CORS. |
