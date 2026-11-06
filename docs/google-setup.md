# Google Drive API & OAuth Setup Guide / Hướng dẫn cài đặt Google Drive API

[Tiếng Việt](#hướng-dẫn-từng-bước-tiếng-việt) · [English](#step-by-step-instructions-english)

## Nguyên tắc / Rules

- **My Drive của chính chủ / Owner's My Drive:** OAuth phải dùng tài khoản sở hữu thư mục đích. Backend kiểm tra owner, loại thư mục, trạng thái chưa xóa và `canAddChildren`; chỉ có quyền Editor là chưa đủ. Shared Drives và Service Account không được hỗ trợ trong luồng My Drive này. Chia sẻ folder cho Service Account không cấp quota/ownership cá nhân. / OAuth must use the destination folder's owner account. The backend checks ownership, folder type, non-trashed state, and `canAddChildren`; Editor access is insufficient. Shared Drives and Service Account credentials are not supported for this My Drive flow; sharing a folder with a Service Account does not provide personal quota/ownership.
- **Quyền tối thiểu / Least privilege:** Chỉ dùng `https://www.googleapis.com/auth/drive.file`. Folder ID không phải permission; mở folder trên drive.google.com cũng không cấp quyền cho app. Không nhập token/client của rclone hoặc tự đổi sang scope toàn quyền `drive`. / Use only `https://www.googleapis.com/auth/drive.file`. A Folder ID is not permission, and opening a folder on drive.google.com does not authorize the app. Do not import rclone tokens/clients or silently switch to the full `drive` scope.
- **Hai nguồn tài khoản / Two account sources:** Tài khoản kết nối qua Web OAuth lưu trong SQLite, tối đa 10 tài khoản chưa xóa; mỗi tài khoản có root **Gather Uploads** do app tạo trong My Drive, không có parent. Tài khoản legacy `env` là tùy chọn, dùng `DRIVE_FOLDER_ID` làm parent. “Team Uploads” chỉ là nhãn UI. Folder thủ công chỉ hỗ trợ `env`; đổi mặc định không đổi link cũ. / Web OAuth accounts live in SQLite, with up to 10 non-deleted accounts; each has an app-created **Gather Uploads** root in My Drive, without a parent. The optional legacy `env` account uses `DRIVE_FOLDER_ID` as its parent. “Team Uploads” is only a UI label. Manual folders are supported only for `env`; changing the default does not retarget existing links.
- **Hai gate riêng / Two separate gates:** Helper và bootstrap kiểm tra metadata/quyền phía server. Chúng không chứng minh auto-create với ID cấp trước, browser PUT, CORS, chunk recovery hoặc upload hoàn tất. Cần live gate được owner phê duyệt từ origin thực tế trước rollout; mock tests không thay thế gate này. / The helper and bootstrap check server-side metadata/access. They do not prove preallocated-ID folder creation, browser PUT, CORS, chunk recovery, or completed uploads. An owner-approved live gate from the actual origin is required before rollout; mocked tests do not replace it.
- **Bí mật / Secrets:** JSON client, refresh token, `.env`, `.env.google-setup` và URL phiên upload phải được giữ kín; không đưa vào chat, Git, `VITE_*`, build args, log, HAR hoặc ảnh chụp. Mọi ID/path trong ví dụ dưới đây là placeholder. / Keep client JSON, refresh tokens, `.env`, `.env.google-setup`, and upload-session URLs private; never put them in chat, Git, `VITE_*`, build args, logs, HAR files, or screenshots. IDs/paths below are placeholders.

## Hướng dẫn từng bước (Tiếng Việt)

Các lệnh consent/tạo folder dưới đây dành cho operator chạy **cục bộ sau khi chủ Drive đồng ý**. Không chạy helper trên server công khai hoặc qua Cloudflare Tunnel.

### 1. Chuẩn bị Google Cloud và consent

1. Mở [Google Cloud Console](https://console.cloud.google.com/), tạo/chọn project riêng cho uploader và bật **Google Drive API** trong **APIs & Services → Library**.
2. Cấu hình **OAuth consent screen** (giao diện Console có thể hiển thị Google Auth Platform): tên app, email hỗ trợ/liên hệ và scope `https://www.googleapis.com/auth/drive.file`.
3. Chọn audience phù hợp: **Internal** chỉ dành cho tổ chức Google Workspace đủ điều kiện; tài khoản Gmail cá nhân dùng **External**. Nếu External đang **Testing**, thêm tài khoản chủ My Drive vào test users.
4. Với External Testing và Drive scope, refresh token có thể hết hạn sau **7 ngày**. Trước rollout Web OAuth, chủ project phải **Publish app → Production** và kiểm tra yêu cầu publishing/verification hiện hành của Google; đây là live gate riêng, không phải thao tác tự động của Gather. Internal/Production **không bảo đảm token vĩnh viễn**: người dùng, chính sách hoặc giới hạn của Google vẫn có thể thu hồi/làm token hết hiệu lực.
5. Khi consent, kiểm tra đúng tài khoản, project và quyền yêu cầu. Không mặc định bỏ qua cảnh báo app chưa được xác minh; dừng để kiểm tra cấu hình/chính sách nếu có cảnh báo ngoài dự kiến.

### 2. Chọn đúng loại OAuth client

| Luồng | Loại client và callback | Giới hạn |
| --- | --- | --- |
| **Helper local được hỗ trợ**: `tools/google-connect.ts` | Tạo **OAuth client ID → Desktop app**, tải JSON chứa khóa `installed` và giữ ngoài repo ở nơi riêng tư. Helper dùng `http://127.0.0.1:<temporary-port>/oauth2callback`. | Không dùng Web client JSON; không thêm callback production hoặc Playground cho Desktop helper. |
| **Kết nối nhiều tài khoản trong Gather** | Tạo **OAuth client ID → Web application** trong **cùng Google Cloud project** với Desktop client cũ (nếu có). Đăng ký chính xác `<APP_ORIGIN>/api/admin/google/callback` trong **Authorized redirect URIs**. | JSON phải có khóa `web`, không phải `installed`. Không dùng Playground hoặc callback Desktop cho luồng này; Authorized JavaScript origins không thay redirect URI và không chứng minh browser upload CORS. |

Repo chưa có Google Picker. Nếu bắt buộc dùng folder cũ chưa được app cấp quyền, **dừng và yêu cầu một task Picker riêng** cùng Google Cloud project/app; không sửa scope để vượt qua gate. Không tự tạo callback trên domain công khai để thay callback Desktop.

### 2.1 Thiết lập Web OAuth qua admin/API

<img src="images/google-setup.png" width="720" alt="Tab Tài khoản Google khi chưa cấu hình: 3 bước trong Google Cloud Console và form lưu tệp JSON ứng dụng Web">

1. Cấu hình các biến runtime bắt buộc trong README và khởi động app. **Không cần** `DRIVE_FOLDER_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` hay `GOOGLE_WEB_CLIENT_*` để mở admin lần đầu. Bỏ hẳn biến Google chưa dùng, không để biến legacy rỗng: env được cung cấp nhưng thiếu/sai vẫn làm startup thất bại. Nếu copy `.env.example`, xóa/comment các dòng `GOOGLE_SERVICE_ACCOUNT_*` cho cả hai luồng OAuth; Web-only còn phải bỏ cả bốn dòng legacy Google.
2. Mở `<APP_ORIGIN>/admin`, đăng nhập rồi chọn tab **Tài khoản Google** (`/admin/google`). Admin có ba tab: **Link chia sẻ** (`/admin`), **Hoạt động** (`/admin/activity`) và **Tài khoản Google**. Khi chưa cấu hình Web client, tab hiển thị hướng dẫn bốn bước:
   1. **Mở đúng dự án, bật Drive API:** chọn cùng Google Cloud project với ứng dụng đang dùng (Desktop cũ nếu có), chỉ tạo mới nếu chưa có; bật **Google Drive API**. Đổi project có thể làm app mất quyền với folder cũ.
   2. **Thiết lập màn hình đồng ý:** chọn **External**, chỉ thêm `drive.file`, bấm **Publish app** để chuyển sang **Production**. Testing có thể làm token hết hạn sau 7 ngày và yêu cầu thêm từng test user; xem lưu ý publishing ở mục 1.
   3. **Tạo ứng dụng Web:** trong **Clients → Create client**, chọn **Web application**, không chọn Desktop app. Bấm **Sao chép URI**, thêm chính xác URI vào **Authorized redirect URIs**, rồi tải JSON có khóa `web`. URI là `<APP_ORIGIN>/api/admin/google/callback`, phải khớp từng ký tự, kể cả scheme và path. Origin dev, build và HTTPS khác nhau thì URI cũng khác nhau; tunnel đổi hostname cần đăng ký URI mới trước khi kết nối lại, không expose callback Desktop.
   4. **Lưu ứng dụng Web:** giữ chế độ **Tệp JSON**, thả/chọn một tệp `.json` không rỗng (tối đa 16 KiB) hoặc dán nguyên JSON `web` vào **Nội dung JSON của ứng dụng Web**. Hoặc chọn **Mã & bí mật** rồi nhập **Mã ứng dụng (Client ID)** và **Bí mật ứng dụng (Client Secret)**. Nhập **Mật khẩu quản trị hiện tại**, bấm **Lưu cấu hình**. Secret được mã hóa trong SQLite bằng `UPLOAD_URL_ENCRYPTION_KEY`, không hiển thị lại; không cần restart để kết nối.
3. Sau khi owner duyệt, bấm **Kết nối tài khoản Google**; app điều hướng sang Google, chọn chủ My Drive và consent đúng `drive.file`. Sau callback, app mở lại tab **Tài khoản Google** (`/admin/google`) và hiển thị kết quả, kể cả khi cần đăng nhập lại. Mỗi tài khoản mới tạo root **Gather Uploads** bằng ID cấp trước; tài khoản đầu tiên làm default khi không có `env`.
4. Khi đã cấu hình, mỗi thẻ tài khoản hiển thị trạng thái, dung lượng và số link. Dùng **Kiểm tra** để cập nhật root/quota (cần phê duyệt live), **★ Đặt mặc định** cho link mới, **Kết nối lại** khi cần cấp quyền lại/đang tạo thư mục, **Tắt tài khoản** để ngừng nhận upload mới, **Bật lại** hoặc **Xóa tài khoản** theo trạng thái. Thẻ `env` chỉ có **Kiểm tra**; thông tin đăng nhập và các thay đổi khác được quản lý trên server. Khối **Ứng dụng OAuth** hiển thị trạng thái, hint mã ứng dụng, nơi lưu, quyền và **Sao chép URI**; dùng **Thay cấu hình ứng dụng** cho cấu hình DB hoặc **Xem hướng dẫn**. Đổi Client ID cần kết nối lại các tài khoản dùng ID cũ; giữ cùng project để bảo toàn quyền folder.
5. Tùy chọn cấu hình cả cặp `GOOGLE_WEB_CLIENT_ID` + `GOOGLE_WEB_CLIENT_SECRET` trong runtime: env **ưu tiên** DB và chỉ đọc trong tab; không dùng Desktop credentials làm Web client. Bỏ cặp env và restart mới có thể lưu client qua UI/API (`PUT` bị chặn `OAUTH_CLIENT_FROM_ENV` khi còn cặp env).

**Tùy chọn nâng cao — API:** Dùng client admin cùng-origin đã được duyệt theo bảng dưới. `GET /api/admin/google/client` trả `redirectUri`, trạng thái/source và hint, không trả secret. Với `POST /api/admin/google/connect`, điều hướng **top-level** tới `authUrl` trong cùng browser, không fetch-follow hoặc ghi URL/code/state vào log. Callback dùng state một lần/PKCE S256/nonce cookie `HttpOnly; Secure; SameSite=Lax`, TTL 10 phút, tối đa 5 state pending. Server trả `303` về `/admin?google=connected` hoặc lỗi allowlist; frontend xóa query callback và mở `/admin/google`. Callback không cần admin cookie. Mọi mutation admin dưới đây cần cookie đăng nhập, exact `Origin`, `Content-Type: application/json` và `X-CSRF-Token` từ phiên admin; không truyền secrets bằng CLI/history hoặc dán response có URL OAuth vào ticket.

| API | Body / kết quả chính |
| --- | --- |
| `GET /api/admin/google/client` | Không body; lấy `redirectUri` và `source` (`env`, `db`, hoặc `null`). |
| `PUT /api/admin/google/client` | `{ currentPassword, clientId, clientSecret }` **hoặc** `{ currentPassword, json }`; `json` là chuỗi JSON `web`. `REDIRECT_URI_MISSING` chỉ là cảnh báo, không tự sửa Google Console. |
| `POST /api/admin/google/connect` | `{}` → `{ authUrl }`; mở URL bằng navigation cùng browser đã nhận nonce cookie. |
| `GET /api/admin/google/accounts` | Danh sách không có token/secret; lấy UUID tài khoản hoặc `env`. |
| `POST /api/admin/google/accounts/:id/check` | `{}`; kiểm root/quota qua Google, cần phê duyệt live. |
| `PATCH /api/admin/google/accounts/:id` | `{ isDefault: true }` hoặc `{ disabled: true/false }`; `env` chỉ đổi default. |
| `DELETE /api/admin/google/accounts/:id` | `{}`; không xóa `env`; xem tác động revoke trong [operations §6.4](operations.md#64-tài-khoản-khóa-và-phục-hồi--accounts-keys-and-recovery). |
| `POST /api/admin/shares` | Auto: `{ title, folderMode: "auto", accountId }`, kèm `Idempotency-Key` UUID-v4. Bỏ `accountId` thì chọn default tại lúc reserve; retry giữ nguyên account/payload/key. Manual chỉ cho `accountId: "env"`. |
| `POST /api/admin/shares/:id/account` | `{ accountId, expectedAccountId }`; cả hai là `env` hoặc UUID. Không có `requestId`/transfer ledger; `409 SHARE_ACCOUNT_CHANGED` phải refresh share, không retry mù. |

Không có tài khoản vẫn cho phép startup/admin/health ready để setup; **không có nghĩa là đã sẵn sàng nhận upload**. Tài khoản `disabled` chặn upload mới nhưng vẫn cho verify upload cũ; `needs_reauth`/`provisioning` không usable, không tự fallback sang env/default. Gather vẫn giả định **một tiến trình Node**: session admin/sender và limiter ở RAM; restart làm admin đăng xuất như trước. Telemetry chỉ best-effort, không phải bằng chứng file đã lưu.

### 3. Chạy Desktop helper và chọn parent (legacy `env`, tùy chọn)

Thiết lập một parent (thường gọi là Team Uploads) cho deployment; không chạy helper cho từng chiến dịch. Từ thư mục gốc repo, chọn **một** trong hai chế độ. Thay path/name/ID placeholder bằng giá trị operator đã duyệt; không truyền client secret hay token trên command line.

**Parent mới — chỉ chạy khi đã đồng ý tạo folder:**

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

`.env` phải có đủ cấu hình runtime trong [README](../README.md#tiếng-việt). Bước bootstrap dưới đây **chỉ dành cho legacy `env`**; Web OAuth dùng connect/check account ở mục 2.1. Chọn `APP_ORIGIN` theo nơi browser thực sự mở:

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

Bootstrap chỉ đọc metadata/quyền của `DRIVE_FOLDER_ID`; không consent, tạo folder/file hay thử PUT từ browser. Server dùng cùng ID này làm **parent auto** và kiểm tra readiness tại `/health/ready`; `/health/live` chỉ chứng minh process đang đáp ứng. Sau khi đổi env cần khởi động lại process. Auto request mới dùng parent mới; link cũ giữ đích đã lưu, request pending giữ parent snapshot cũ, không tự chuyển đích nếu mất quyền parent cũ.

### 5. Tạo link tự động hoặc chọn folder thủ công

Tab **Link chia sẻ** dùng thẻ radio để chọn tài khoản cho link mới và **Chuyển tài khoản** cho link có sẵn. Manual chỉ dùng `env`. Child của tài khoản DB nằm dưới root **Gather Uploads**, không phải `DRIVE_FOLDER_ID`; API ở mục 2.1 là tùy chọn nâng cao.

1. Mở `<APP_ORIGIN>/admin`, đăng nhập bằng `ADMIN_PASSWORD`. Trong **Tạo link mới**, chọn thẻ tài khoản đang hoạt động ở **Lưu vào tài khoản** (ban đầu chọn mặc định nếu có), giữ **Tạo thư mục mới**. Nhập tên chiến dịch/link, PIN tùy chọn (ít nhất 4 ký tự) và hạn mức mỗi file; **không cần dán Folder ID**. Tài khoản không hoạt động không chọn được; mở **Tài khoản Google** để kiểm tra/kết nối thêm.
2. Preview `Gather Uploads / <tên link>` (DB) hoặc `Team Uploads / <tên link>` (`env`) chỉ là nhãn. Backend dùng root đã lưu của tài khoản DB hoặc `DRIVE_FOLDER_ID` của `env`, không tìm parent theo tên. Tên auto được trim/NFC, tối đa 200 UTF-16 code units, không có `/`, `\`, ký tự điều khiển hoặc chỉ là `.`/`..`. Chọn **Tạo link chia sẻ** để tạo một child trực tiếp, xác minh rồi mới công bố link; hai yêu cầu mới khác nhau vẫn có hai folder riêng dù trùng tên.
3. Chỉ khi chọn tài khoản `env`, nếu cần đích có sẵn, chọn **Dùng thư mục có sẵn** rồi điền **Google Drive Folder ID / URL**, ví dụ `https://drive.google.com/drive/folders/<authorized-folder-id>`. Folder phải thuộc chủ OAuth, được cùng app cấp quyền `drive.file`, chưa xóa và cho phép thêm file; manual không tạo folder và không tự chuyển sang auto nếu ID sai. Không cần chạy lại helper cho mỗi link auto.
4. Mỗi link lưu child/manual folder của riêng nó; người gửi không được chọn đích. Đổi tên share không đổi tên folder; deactivate hoặc xóa share không xóa folder/file trên Drive. Share có lịch sử upload bị chặn xóa; dùng deactivate thay thế. Khi có tài khoản khác đang hoạt động, bấm **Chuyển tài khoản** trên link, chọn thẻ tài khoản đích ở **File mới sẽ vào**, đọc tác động rồi xác nhận **Chuyển tài khoản**. Chỉ upload mới dùng folder được tạo trong root tài khoản đích; file cũ và snapshot upload đang chạy giữ nguyên ở tài khoản cũ. Nếu không có đích hoạt động, kiểm tra/kết nối thêm qua tab **Tài khoản Google**. PATCH share không đổi destination; API chuyển account riêng ở mục 2.1 là tùy chọn nâng cao.
5. Nếu lỗi mạng hoặc lỗi cho phép retry, giữ tab và dùng **Thử lại tạo link** khi nút được mở. UI giữ cùng payload/PIN và `Idempotency-Key` trong bộ nhớ; không đổi tên/PIN/mode để retry. Pending có thể đã tạo folder nhưng chưa có link; backend dùng lại ID đã lưu để phục hồi, không tạo ID mới hay xóa bù trên Drive. Không retry dồn dập khi đang xử lý hoặc chạm quota.
6. Trước **Bắt đầu yêu cầu mới**, làm mới danh sách và kiểm tra Drive vì yêu cầu cũ có thể đã thành công. Reload/đóng tab mất key và khả năng retry của UI; không hứa resume xuyên reload. Không lưu PIN/key bằng browser storage hoặc dump request; nếu không xác định được kết quả, dừng và dùng [runbook recovery](operations.md#62-phục-hồi-yêu-cầu-tạo-link--pending-recovery), không tự xóa folder/record.

**Live gate trước rollout — cần phê duyệt riêng:** Với Web OAuth còn phải duyệt project/client/Production, connect hai account/root, reconnect và switch khi có upload đang chạy; revoke/cleanup là quyền riêng — xem [checklist đầy đủ](operations.md#63-live-approval-gate--phê-duyệt-thao-tác-google-thật). Với cùng OAuth owner/app `drive.file` và parent đã duyệt, tạo auto link có tên Unicode; kiểm tra child đúng parent/owner, không có quyền `anyone` mới. Replay cùng key bằng client kiểm thử đã duyệt để xác minh workflow ID cấp trước (không dump PIN/header/capability). Thử manual folder đã được app cấp quyền; upload ảnh nhỏ và video được duyệt qua link, kiểm pause/resume/retry, Google `308`/`Range`/status query và backend xác minh file nằm trong child. Mock/bootstrap/health không chứng minh Google hỗ trợ fixed-ID folder create hoặc browser CORS. Nếu Google từ chối fixed-ID, dừng rollout để sửa thiết kế, không blind POST hay mở rộng scope. Không lưu HAR/trace/log có token/capability và không cleanup Drive nếu chưa được duyệt; thiếu phê duyệt phải báo **“live gate not run”**, không rollout tự động.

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
4. External Testing with Drive scope may issue refresh tokens that expire after **7 days**. Before Web OAuth rollout, the project owner must **Publish app → Production** and review Google's current publishing/verification requirements; this is a separate live gate, not an automatic Gather action. Internal/Production **does not make tokens permanent**: users, policies, or Google limits can still revoke/invalidate them.
5. Check the account, project, and requested permissions at consent. Do not routinely bypass unverified-app warnings; stop and review unexpected warnings against your configuration/policy.

### 2. Select the correct OAuth client type

| Flow | Client type and callback | Limits |
| --- | --- | --- |
| **Supported local helper**: `tools/google-connect.ts` | Create **OAuth client ID → Desktop app**, download JSON containing the `installed` key, and store it privately outside the repo. The helper uses `http://127.0.0.1:<temporary-port>/oauth2callback`. | Do not use Web client JSON or configure production/Playground callbacks for the Desktop helper. |
| **Multiple accounts in Gather** | Create **OAuth client ID → Web application** in the **same Google Cloud project** as the old Desktop client, if present. Register exactly `<APP_ORIGIN>/api/admin/google/callback` under **Authorized redirect URIs**. | JSON must contain `web`, not `installed`. Do not use Playground or the Desktop callback for this flow; Authorized JavaScript origins do not replace the redirect URI or prove browser upload CORS. |

There is no Google Picker flow in this repo. If an existing folder has not been authorized for this app, **stop and request a separate Picker task** under the same Google Cloud project/app; do not widen the scope to bypass the gate. Do not replace the Desktop callback with a public-domain callback.

### 2.1 Set up Web OAuth through admin/API

<img src="images/google-setup.png" width="720" alt="Google accounts tab before setup: three Cloud Console steps and the Web client JSON form">

1. Configure the required runtime variables in README and start the app. First-run admin **does not require** `DRIVE_FOLDER_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, or `GOOGLE_WEB_CLIENT_*`. Omit unused Google variables entirely rather than leaving legacy variables empty: a supplied incomplete/invalid environment still fails startup. If copying `.env.example`, remove/comment `GOOGLE_SERVICE_ACCOUNT_*` lines for either OAuth flow; Web-only setup must also omit all four legacy Google lines.
2. Open `<APP_ORIGIN>/admin`, sign in, and select **Tài khoản Google** (Google accounts, `/admin/google`). Admin has three tabs: **Link chia sẻ** (share links, `/admin`), **Hoạt động** (activity, `/admin/activity`), and **Tài khoản Google**. When no Web client is configured, the tab shows a four-step guide:
   1. **Mở đúng dự án, bật Drive API** (open the correct project and enable Drive API): select the same Google Cloud project as the existing application (the old Desktop client, if present); create one only if needed. Enable **Google Drive API**. Changing projects can remove app access to old folders.
   2. **Thiết lập màn hình đồng ý** (configure consent): choose **External**, add only `drive.file`, and select **Publish app** to switch to **Production**. Testing may expire tokens after seven days and requires adding each test user; see the publishing notes in section 1.
   3. **Tạo ứng dụng Web** (create a Web application): under **Clients → Create client**, choose **Web application**, not Desktop app. Select **Sao chép URI** (copy URI), add that exact URI to **Authorized redirect URIs**, and download the JSON containing `web`. The URI is `<APP_ORIGIN>/api/admin/google/callback` and must match character for character, including scheme and path. Dev, built-app, and HTTPS origins have different URIs; a tunnel hostname change requires registering the new URI before reconnecting, never exposing the Desktop callback.
   4. **Lưu ứng dụng Web** (save the Web application): keep **Tệp JSON** (JSON file), drop/select one non-empty `.json` file (up to 16 KiB), or paste the complete `web` JSON into **Nội dung JSON của ứng dụng Web** (Web application JSON content). Alternatively choose **Mã & bí mật** (ID & secret) and enter **Mã ứng dụng (Client ID)** and **Bí mật ứng dụng (Client Secret)**. Enter **Mật khẩu quản trị hiện tại** (current admin password) and select **Lưu cấu hình** (save configuration). The secret is encrypted in SQLite with `UPLOAD_URL_ENCRYPTION_KEY` and never displayed again; no restart is needed to connect.
3. After owner approval, select **Kết nối tài khoản Google** (connect Google account); the app navigates to Google, where you select the My Drive owner and consent to exactly `drive.file`. After the callback, the app reopens **Tài khoản Google** (`/admin/google`) and shows the result, including when sign-in is needed again. Each new account gets a preallocated-ID **Gather Uploads** root; the first account becomes default when no `env` account exists.
4. Once configured, each account card shows status, storage, and link count. Use **Kiểm tra** (check) to update root/quota (live approval required), **★ Đặt mặc định** (set default) for new links, **Kết nối lại** (reconnect) when reauthorization/root provisioning is needed, **Tắt tài khoản** (disable) to stop new uploads, **Bật lại** (re-enable), or **Xóa tài khoản** (delete), depending on status. The `env` card only has **Kiểm tra**; credentials and other changes are managed on the server. **Ứng dụng OAuth** shows status, a client-ID hint, source, scope, and **Sao chép URI**; use **Thay cấu hình ứng dụng** (change application configuration) for DB configuration or **Xem hướng dẫn** (view guide). Changing Client ID requires reconnecting accounts using the old ID; keep the same project to preserve folder access.
5. Optionally supply both `GOOGLE_WEB_CLIENT_ID` + `GOOGLE_WEB_CLIENT_SECRET` at runtime: env **overrides** DB and is read-only in the tab; Desktop credentials are not Web credentials. Remove the env pair and restart before saving the client through UI/API (`PUT` returns `OAUTH_CLIENT_FROM_ENV` while the env pair remains).

**Advanced option — API:** Use an approved same-origin admin client with the table below. `GET /api/admin/google/client` returns `redirectUri`, configuration/source, and a hint, never the secret. For `POST /api/admin/google/connect`, navigate **top-level** to `authUrl` in the same browser; do not fetch-follow or log URLs/code/state. The callback uses single-use state/PKCE S256/a `HttpOnly; Secure; SameSite=Lax` nonce cookie, a ten-minute TTL, and at most five pending states. The server returns `303` to `/admin?google=connected` or an allowlisted error; the frontend removes callback query parameters and opens `/admin/google`. The callback does not require the admin cookie. All admin mutations below require the login cookie, exact `Origin`, `Content-Type: application/json`, and the admin session's `X-CSRF-Token`. Do not pass secrets through CLI/history or paste OAuth-URL responses into tickets.

| API | Body / main result |
| --- | --- |
| `GET /api/admin/google/client` | No body; returns `redirectUri` and `source` (`env`, `db`, or `null`). |
| `PUT /api/admin/google/client` | `{ currentPassword, clientId, clientSecret }` **or** `{ currentPassword, json }`; `json` is a `web` JSON string. `REDIRECT_URI_MISSING` is only a warning; it does not update Google Console. |
| `POST /api/admin/google/connect` | `{}` → `{ authUrl }`; navigate in the same browser that received the nonce cookie. |
| `GET /api/admin/google/accounts` | Token/secret-free list; obtain the account UUID or `env`. |
| `POST /api/admin/google/accounts/:id/check` | `{}`; checks the root/quota with Google, requiring live approval. |
| `PATCH /api/admin/google/accounts/:id` | `{ isDefault: true }` or `{ disabled: true/false }`; `env` only supports default selection. |
| `DELETE /api/admin/google/accounts/:id` | `{}`; cannot delete `env`; see revoke effects in [operations §6.4](operations.md#64-tài-khoản-khóa-và-phục-hồi--accounts-keys-and-recovery). |
| `POST /api/admin/shares` | Auto: `{ title, folderMode: "auto", accountId }`, with a UUID-v4 `Idempotency-Key`. Omitting `accountId` selects the default at reservation; retries retain account/payload/key. Manual is only for `accountId: "env"`. |
| `POST /api/admin/shares/:id/account` | `{ accountId, expectedAccountId }`; each is `env` or a UUID. No `requestId`/transfer ledger; refresh the share on `409 SHARE_ACCOUNT_CHANGED`, never retry blindly. |

With no accounts, startup/admin/health readiness remain available for setup; this **does not mean uploads are configured**. `disabled` blocks new uploads but still allows old-upload verification; `needs_reauth`/`provisioning` are unusable and never fall back to env/default. Gather still assumes **one Node process**: admin/sender sessions and limiters remain in RAM; restart signs admins out as before. Telemetry is best-effort, not evidence that a file was stored.

### 3. Run the Desktop helper and choose a parent (optional legacy `env`)

Set up one parent (usually called Team Uploads) for the deployment; do not run the helper for each campaign. From the repo root, select **one** mode. Replace the path/name/ID placeholders with approved operator values; never put client secrets or tokens on the command line.

**New parent — only after approving folder creation:**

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

Provide all runtime configuration in [README](../README.md#english). The bootstrap below is **only for legacy `env`**; Web OAuth uses account connect/check in section 2.1. Set `APP_ORIGIN` to the origin actually opened in the browser:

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

Bootstrap only reads metadata/access for `DRIVE_FOLDER_ID`; it does not perform consent, create folders/files, or test browser PUT. The server uses the same ID as the **auto parent** and for `/health/ready`; `/health/live` only shows that the process responds. Restart after environment changes. New auto requests use the new parent; existing links keep their saved destination, and pending requests keep their original parent snapshot. Loss of access to the old parent never silently retargets them.

### 5. Create an auto link or select a manual folder

**Link chia sẻ** uses radio cards to select an account for new links and **Chuyển tài khoản** (switch account) for existing links. Manual folders are only for `env`. A DB account's children are under **Gather Uploads**, not `DRIVE_FOLDER_ID`; section 2.1's API is an advanced option.

1. Open `<APP_ORIGIN>/admin` and sign in with `ADMIN_PASSWORD`. In **Tạo link mới**, select an active account card under **Lưu vào tài khoản** (save to account; initially the default if available), and keep **Tạo thư mục mới** (create a new folder). Enter the campaign/link title, optional PIN (at least four characters), and per-file limit; **no Folder ID is required**. Inactive accounts cannot be selected; open **Tài khoản Google** to check/connect more accounts.
2. The `Gather Uploads / <title>` (DB) or `Team Uploads / <title>` (`env`) preview is only a label. The backend uses the DB account's saved root or `env`'s `DRIVE_FOLDER_ID`, not a parent-name lookup. Auto names are trimmed/NFC-normalized, limited to 200 UTF-16 code units, and cannot contain `/`, `\`, control characters, or be just `.`/`..`. Select **Tạo link chia sẻ**: one direct child is created and verified before publishing the link. Different new requests get separate folders even with the same title.
3. Only with the `env` account selected, for an existing destination, select **Dùng thư mục có sẵn** (use an existing folder) and enter **Google Drive Folder ID / URL**, such as `https://drive.google.com/drive/folders/<authorized-folder-id>`. It must be owned by the OAuth user, authorized for the same app under `drive.file`, non-trashed, and writable. Manual mode does not create a folder or fall back to auto when the ID is invalid. Do not rerun the helper for every auto link.
4. Each link stores its own child/manual destination; senders cannot choose it. Renaming a share does not rename its folder; deactivating or deleting a share does not delete Drive folders/files. Shares with upload history cannot be deleted; deactivate them instead. When another active account is available, select the link's **Chuyển tài khoản**, choose a destination card under **File mới sẽ vào** (new files will go to), review the effects, and confirm **Chuyển tài khoản**. Only new uploads use the folder created in the destination account's root; old files and in-flight upload snapshots stay in the old account. If no active destination exists, check/connect more accounts through **Tài khoản Google**. Share PATCH cannot change the destination; section 2.1's separate account-switch API is an advanced option.
5. On a network or retryable failure, keep the tab open and use **Thử lại tạo link** (retry) once enabled. The UI retains the same payload/PIN and `Idempotency-Key` in memory; do not change title/PIN/mode for a retry. A pending request may already have created a folder without a link. The backend recovers with the saved ID, without allocating a replacement or compensating Drive deletion. Do not repeatedly retry an in-progress or quota-limited request.
6. Before **Bắt đầu yêu cầu mới** (start a new request), refresh the list and inspect Drive: the old request may have succeeded. Reloading/closing the tab loses the UI key/retry state; cross-reload resume is not supported. Do not store the PIN/key in browser storage or dump requests. If the outcome remains uncertain, stop and follow [pending recovery](operations.md#62-phục-hồi-yêu-cầu-tạo-link--pending-recovery), not manual folder/record deletion.

**Pre-rollout live gate — separate approval required:** Web OAuth also needs approval for project/client/Production, two-account/root connection, reconnect and switching with in-flight uploads; revoke/cleanup are separate permissions — see the [full checklist](operations.md#63-live-approval-gate--phê-duyệt-thao-tác-google-thật). Using the same OAuth owner/app `drive.file` and approved parent, create an approved Unicode-named auto link; verify its child parent/owner and absence of a new `anyone` grant. Replay the same key using an approved test client to validate preallocated-ID behavior without dumping PINs/headers/capabilities. Test an already-authorized manual folder, then upload an approved small image and video through the link; check pause/resume/retry, Google `308`/`Range`/status queries, and backend-verified placement in the child. Mocks/bootstrap/health do not prove Google's fixed-ID folder-create support or browser CORS. If Google rejects fixed IDs, stop rollout for a design change, never blind POST or widen the scope. Do not save token/capability-bearing HAR/trace/logs or clean up Drive without approval. Without approval, report **“live gate not run”** and do not roll out automatically.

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
| Auto/manual create lỗi mạng hoặc retryable `CONFLICT` / `DRIVE_UNAVAILABLE` | Giữ tab, chờ nút retry rồi dùng cùng key/payload. Có thể đã có folder pending; không đổi key hoặc chạy helper để tạo lại. Sau reload kiểm danh sách/Drive và theo runbook. | Keep the tab open; wait for retry and reuse the same key/payload. A pending folder may exist; do not rotate the key or rerun the helper to recreate it. After reload, review the list/Drive and follow the runbook. |
| Create `CONFLICT` không retryable | Không ép sửa marker/parent/name hoặc xóa record/folder; kiểm request có bị đổi payload/PIN hoặc share đã bị xóa. Dừng để điều tra riêng tư. | Do not force marker/parent/name changes or delete records/folders. Check for changed payload/PIN or a deleted share, then stop for private investigation. |
| `FORBIDDEN_ORIGIN` / login lỗi sau đổi tunnel | Đối chiếu exact `APP_ORIGIN`, restart app, mở đúng hostname và đăng nhập lại. Không dùng origin cũ hoặc bỏ cookie `Secure`. | Check exact `APP_ORIGIN`, restart, browse the correct hostname, and sign in again. Do not use the old origin or remove cookie `Secure`. |
| Browser PUT/CORS hoặc `Range` không hoạt động | Dừng rollout; kiểm tra request/response Google đã được che capability. Không coi bootstrap, Console origin hay tunnel là bằng chứng CORS. | Stop rollout and inspect Google requests/responses with capabilities redacted. Bootstrap, Console origin settings, and the tunnel do not prove CORS. |
