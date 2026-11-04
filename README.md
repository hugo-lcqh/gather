<a id="top"></a>

<h1 align="center">Gather</h1>

<p align="center">
  <strong>Gửi ảnh &amp; video nguyên bản vào Google Drive của nhóm qua một link — không cần tài khoản Google.</strong><br>
  Original photos &amp; videos, one link to your team's Google Drive — no Google account needed to send.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-22%20%7C%2024-5FA04E?logo=nodedotjs&amp;logoColor=white" alt="Node.js 22 / 24">
  <img src="https://img.shields.io/badge/TypeScript-7.0.2-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript 7.0.2">
  <img src="https://img.shields.io/badge/React-19.3.1-149ECA?logo=react&amp;logoColor=white" alt="React 19.3.1">
  <img src="https://img.shields.io/badge/Vite-8.3.5-646CFF?logo=vite&amp;logoColor=white" alt="Vite 8.3.5">
  <img src="https://img.shields.io/badge/Express-5.3.0-000000?logo=express&amp;logoColor=white" alt="Express 5.3.0">
  <img src="https://img.shields.io/badge/SQLite-metadata-003B57?logo=sqlite&amp;logoColor=white" alt="SQLite — lưu metadata / metadata storage">
  <img src="https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&amp;logoColor=white" alt="Docker — có Dockerfile / Dockerfile included">
  <img src="https://img.shields.io/badge/Google%20Drive%20API-v3-4285F4?logo=googledrive&amp;logoColor=white" alt="Google Drive API v3">
</p>

<p align="center"><code>gdrive-team-uploader</code> · tên repository / repository name</p>

<p align="center"><a href="#tiếng-việt">Tiếng Việt</a> · <a href="#english">English</a></p>

**Khám phá nhanh:** [Giao diện](#screenshots) · [Điểm nổi bật](#highlights-vi) · [Cách hoạt động](#how-it-works) · [Bắt đầu nhanh](#quick-start-vi) · [Công nghệ](#technology) · [Tài liệu](#documentation)<br>
**Explore:** [Screenshots](#screenshots) · [Highlights](#highlights-en) · [How it works](#how-it-works) · [Quick start](#quick-start-en) · [Technology](#technology) · [Docs](#documentation)

---

<a id="screenshots"></a>

## Giao diện / Screenshots

**Ảnh chụp dùng dữ liệu mẫu, không chứa thông tin đăng nhập thật. / Screenshots use sample data, not real credentials.** Giao diện ứng dụng hiện dùng tiếng Việt. / The application UI is currently in Vietnamese.

| Người gửi làm quen / Sender introduction | Quản lý link / Link management |
| :---: | :---: |
| <img src="docs/images/sender-identify.png" width="440" alt="Người gửi nhập tên để bắt đầu / Sender enters a name to get started"> | <img src="docs/images/admin-links.png" width="440" alt="Admin tạo và sao chép link chia sẻ / Admin creates and copies share links"> |
| Nhập tên, mở khóa bằng PIN nếu có. / Enter a name and a PIN when required. | Tạo không gian nhận file và chọn thư mục đích. / Create a collection link and choose its destination. |

**Gửi file nhiều luồng, theo dõi tiến độ / Concurrent uploads and progress**

| Sáng / Light | Tối / Dark |
| :---: | :---: |
| <img src="docs/images/sender-upload.png" width="440" alt="Hàng đợi gửi file giao diện sáng, tiến độ và điều khiển 1–4 luồng / Light upload queue with progress and 1–4 concurrent uploads"> | <img src="docs/images/sender-upload-dark.png" width="440" alt="Hàng đợi gửi file giao diện tối với tạm dừng và thử lại / Dark upload queue with pause and retry controls"> |

*Đợt gửi mẫu có file đã lưu, đang tải, chờ, tạm dừng và lỗi. / A sample batch shows saved, uploading, queued, paused, and failed files.*

**Hoạt động và giám sát trực tiếp / Activity and live monitoring**

| Sáng / Light | Tối / Dark |
| :---: | :---: |
| <img src="docs/images/admin-activity.png" width="440" alt="Dashboard Admin giao diện sáng, thống kê và giám sát upload / Light admin dashboard with upload statistics and live monitoring"> | <img src="docs/images/admin-activity-dark.png" width="440" alt="Dashboard Admin giao diện tối, người gửi và tín hiệu upload / Dark admin dashboard with senders and upload telemetry"> |

*Số liệu mẫu phân biệt file đã được backend xác minh với tín hiệu tiến độ từ trình duyệt. / Sample data distinguishes backend-verified files from browser-reported progress.*

<a id="how-it-works"></a>

## Cách hoạt động / How it works

```mermaid
flowchart LR
    A["Admin tạo link<br/>Create a share link"] --> B["Người gửi mở /s/slug<br/>Open the share link"]
    B --> C["Backend cấp phiên resumable<br/>Backend issues a session"]
    C --> D["Browser gửi từng chunk tới Drive<br/>Browser sends chunks to Drive"]
    D --> E["Backend xác minh trên Drive<br/>Backend verifies the Drive file"]
```

Admin chọn đích lưu khi tạo link; người gửi nhập tên và PIN nếu có. Backend giữ OAuth credentials và đối chiếu metadata file trên Drive trước khi xác nhận hoàn tất. **Dữ liệu file đi thẳng browser → Google Drive, không qua backend.**

The Admin chooses the destination when creating a link; senders enter their name and an optional PIN. The backend keeps OAuth credentials and checks the Drive file's metadata before confirming completion. **File bytes go directly from the browser to Google Drive, not through the backend.**

---

## Tiếng Việt

[Điểm nổi bật](#highlights-vi) · [Bắt đầu nhanh](#quick-start-vi) · [Cài đặt chi tiết](#cài-đặt-và-cấu-hình) · [Chạy ứng dụng](#chạy-ứng-dụng) · [Cách sử dụng](#cách-sử-dụng) · [Tài liệu](#documentation)

### Giới thiệu

**Gather** (repository `gdrive-team-uploader`) là ứng dụng web nhận ảnh và video vào Google Drive theo phong cách WeTransfer/Dropbox. Admin nhập tên chiến dịch để tạo link; mặc định app **tự tạo một thư mục con riêng** trong parent đã cấu hình (nhãn UI “Team Uploads”), không cần dán Folder ID cho mỗi link. Vẫn có tùy chọn nhập Folder ID/URL thủ công và đặt **mã PIN**. Người gửi chỉ cần mở link, nhập tên và PIN nếu được yêu cầu; không cần đăng nhập Google.

Ứng dụng dùng **Google Drive Resumable Upload trực tiếp từ browser đến Drive**. Backend xác thực, cấp phiên upload và xác minh kết quả; dữ liệu file không đi qua server ứng dụng. Cách này tránh biến server thành nút nghẽn băng thông truyền file, nhưng vẫn chịu giới hạn API, dung lượng Google Drive và tài nguyên xử lý metadata.

<a id="highlights-vi"></a>

### Điểm nổi bật

| | Có gì trong Gather? |
| :---: | --- |
| 🚀 | **Gửi nguyên bản, trực tiếp đến Drive** bằng resumable upload; backend chỉ xử lý metadata và xác minh kết quả. |
| 🎛️ | **Chọn 1–4 luồng đồng thời**, mặc định 3; tạm dừng, tiếp tục, thử lại hoặc hủy từng file trong tab hiện tại. |
| ⏱️ | **Tiến độ từng file và cả đợt**, tốc độ dữ liệu xác nhận và ETA ước tính; phân biệt dữ liệu đã truyền với file đã xác minh. |
| 🔗 | **Link chia sẻ có PIN tùy chọn và hạn mức mỗi file**; API hỗ trợ đặt thời điểm hết hạn (`expiresAt`), form Admin hiện chưa có trường này. |
| 📁 | **Tự tạo thư mục con riêng cho mỗi yêu cầu mới**, hoặc chọn Folder ID/URL hợp lệ để dùng đích có sẵn. |
| 📡 | **Dashboard Admin** quản lý link, thống kê upload đã xác minh, telemetry trực tiếp từ browser và trạng thái truy cập thư mục Drive. |
| 🌓 | **Giao diện sáng, tối hoặc theo hệ thống** cho cả người gửi và Admin. |
| 🔐 | **OAuth chỉ ở backend**, CSP chặt; metadata lưu trong SQLite và URL phiên upload được mã hóa khi lưu. |

<a id="quick-start-vi"></a>

### Bắt đầu nhanh

1. **Chuẩn bị môi trường:** Node.js đúng phiên bản và chỗ lưu SQLite persistent; chạy `npm install`, rồi `cp .env.example .env` — xem [Chuẩn bị](#1-chuẩn-bị).
2. **Điền cấu hình và bí mật:** đặt origin, mật khẩu Admin và hai bí mật độc lập trong `.env` — xem [Điền file `.env`](#2-điền-file-env).
3. **Kết nối My Drive:** bật Google Drive API, tạo OAuth client Desktop riêng, chạy helper sau khi chủ Drive phê duyệt rồi điền OAuth/parent folder vào `.env` — xem [Cấu hình Google Drive](#3-cấu-hình-google-drive).
4. **Khởi chạy:** chọn [Docker Desktop](docs/docker-desktop.md) hoặc `npm run dev` theo [hướng dẫn chạy](#chạy-ứng-dụng); trước rollout phải hoàn tất live gate được phê duyệt, không chỉ kiểm tra tự động.
5. **Tạo link, gửi cho nhóm:** mở `/admin`, tạo link rồi để người gửi mở `/s/<slug>` — xem [Cách sử dụng](#cách-sử-dụng).

### Tính năng và phạm vi

- Trang Admin tại `/admin`: đăng nhập bằng mật khẩu quản trị, tạo và sao chép link `/s/<slug>` với tên link, thư mục con tự động hoặc Folder ID/URL thủ công, PIN tùy chọn và hạn mức mỗi file. Mỗi yêu cầu auto mới có folder riêng dù trùng tên.
- Người gửi kéo/thả hoặc chọn nhiều ảnh/video, xem tiến trình, tạm dừng, tiếp tục, thử lại hoặc hủy upload trong tab hiện tại.
- Tối đa **50 file mỗi lần chọn**, tối đa **10 GiB mỗi file**; Admin có thể đặt mức thấp hơn cho từng link. Giao diện ghi “GB” nhưng tính theo GiB (`1.024³` byte).
- MIME được chấp nhận: JPEG, PNG, GIF, WebP, AVIF, HEIC, HEIF; MP4, QuickTime/MOV, WebM và Matroska/MKV. Đây không phải dịch vụ nhận mọi loại file.
- Trình duyệt gửi từng chunk mặc định **8 MiB**, với **3 upload đồng thời** mặc định, có thể chọn **1–4 luồng**. Giảm số luồng không dừng file đang chạy. Backend xác minh file trên Drive trước khi xác nhận hoàn tất.
- Frontend React/Vite, backend Express/TypeScript, lưu metadata bằng SQLite. OAuth credentials chỉ ở backend; browser nhận URL phiên upload, không nhận OAuth token.

> Phạm vi hiện tại là thư mục **My Drive thuộc sở hữu tài khoản OAuth đã kết nối**, không phải Google Shared Drives. Chỉ có quyền Editor trên thư mục của người khác là chưa đủ; chia sẻ thư mục cá nhân cho Service Account cũng không thay thế được quyền sở hữu và quota My Drive.

### Cài đặt và cấu hình

<details>
<summary>Hướng dẫn chi tiết: chuẩn bị, biến môi trường và Google OAuth</summary>

#### 1. Chuẩn bị

- Node.js **22.x từ 22.22.2** hoặc **24.x từ 24.15.0**, kèm npm (theo `engines` trong `package.json`).
- Một tài khoản chủ My Drive, Google Drive API đã bật và OAuth client **Desktop app** riêng cho uploader. Helper local bên dưới lấy offline refresh token với scope `https://www.googleapis.com/auth/drive.file`; không dùng credential rclone hoặc Service Account.
- Nơi lưu SQLite có quyền ghi và được giữ lại khi triển khai lại.

Thực hiện trong thư mục gốc dự án:

```bash
npm install
cp .env.example .env
```

#### 2. Điền file `.env`

Các giá trị trong dấu `<...>` dưới đây là placeholder, phải thay bằng cấu hình thật:

```dotenv
APP_ORIGIN=http://127.0.0.1:5173
PORT=3000
DATABASE_PATH=./data/uploader.sqlite
DRIVE_FOLDER_ID=<owned-and-authorized-folder-id>

GOOGLE_CLIENT_ID=<oauth-client-id>
GOOGLE_CLIENT_SECRET=<oauth-client-secret>
GOOGLE_REFRESH_TOKEN=<offline-refresh-token>

ADMIN_PASSWORD=<unique-password-at-least-14-characters>
UPLOAD_URL_ENCRYPTION_KEY=<64-hex-characters>
SESSION_PEPPER=<independent-random-secret-at-least-32-bytes>
```

- `APP_ORIGIN` phải đúng origin mà người dùng mở trong browser, gồm scheme và port nếu có, **không có path hoặc dấu `/` cuối**. Production bắt buộc HTTPS; HTTP chỉ được chấp nhận cho loopback.
- `ADMIN_PASSWORD`: tối thiểu 14 ký tự, không dùng làm PIN chia sẻ cho người gửi.
- `UPLOAD_URL_ENCRYPTION_KEY`: khóa đúng 32 byte, mã hóa thành 64 ký tự hex hoặc base64 chuẩn của 32 byte. Dùng để mã hóa URL phiên upload trong SQLite.
- `SESSION_PEPPER`: bí mật độc lập, tối thiểu 32 byte. Không dùng lại encryption key hoặc mật khẩu Admin.
- `DATABASE_PATH`: đường dẫn SQLite persistent; runtime không chấp nhận `:memory:`.
- `DRIVE_FOLDER_ID` bắt buộc: **parent cho auto-create và folder kiểm tra readiness**. Backend tạo một child trực tiếp cho mỗi auto request mới; “Team Uploads” chỉ là nhãn UI, không tìm folder theo tên. Parent và folder manual đều phải thuộc chủ OAuth, được cùng app cấp quyền `drive.file`, chưa xóa và có quyền thêm file. Đổi env/restart chỉ đổi parent cho request mới; link cũ và pending request giữ destination/parent đã lưu.
- `PORT` là tùy chọn, mặc định `3000`. `UPLOADER_INSTANCE_ID` là tùy chọn, mặc định `team-uploader`; giữ ID này ổn định cho cùng deployment.

Để tạo encryption key và session pepper, chạy lệnh sau **hai lần**, lưu hai kết quả khác nhau vào hai biến tương ứng:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Không commit `.env`, không đưa credentials hoặc các bí mật trên vào biến `VITE_*`, mã frontend, log hay ảnh chụp. Với luồng OAuth được khuyến nghị, để trống các biến `GOOGLE_SERVICE_ACCOUNT_*` trong `.env.example`; không cấu hình đồng thời hai phương thức xác thực.

#### 3. Cấu hình Google Drive

Làm theo [hướng dẫn thiết lập Google API/OAuth](docs/google-setup.md). Tạo client **Desktop app**, giữ JSON `installed` ngoài repo. Chỉ sau khi chủ Drive duyệt consent và tạo folder mới, chạy helper local:

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --create-folder "<approved-folder-name>" --confirm-create
```

Helper mở browser, dùng callback loopback với PKCE/state, tạo **parent dùng chung cho các chiến dịch auto** bằng chính app rồi kiểm tra ownership/quyền ghi; không chạy lại helper cho mỗi link. Nó ghi `.env.google-setup` (ignored, quyền `0600`) gồm ba giá trị OAuth và `DRIVE_FOLDER_ID`, không in token và không ghi đè output có sẵn. Nhập các giá trị vào `.env`/runtime secret store bằng editor riêng tư; runtime không tự nạp file setup. Nếu output đã tồn tại hoặc kết quả tạo folder chưa chắc chắn, kiểm tra/cất output và Drive trước khi chạy lại; không retry create mù.

Với scope `drive.file`, biết Folder ID hoặc mở URL Drive **không cấp quyền**. Chế độ `--folder-id "<owned-and-app-authorized-folder-id>"` thay cho hai cờ tạo mới chỉ kiểm tra folder đã thuộc chủ OAuth và được **cùng app** cấp quyền; không cấp quyền mới. Repo chưa có Google Picker: nếu bắt buộc dùng folder cũ ngoài quyền app, dừng để duyệt task Picker riêng, không mở rộng scope. Web client/OAuth Playground là luồng thủ công khác, không thay JSON Desktop cho helper; xem hướng dẫn chi tiết.

Sau khi merge và hoàn thiện cấu hình, chạy kiểm tra chỉ đọc:

```bash
npx tsx tools/google-bootstrap.ts
```

Lệnh này kiểm tra quyền sở hữu và khả năng thêm file vào parent; không thực hiện OAuth consent, không tạo folder/file và **không chứng minh auto-create với ID cấp trước hoặc upload browser/CORS hoạt động**. Trước rollout cần owner phê duyệt live gate từ `APP_ORIGIN`: auto link/replay cùng key, child đúng parent/owner, không thêm quyền `anyone`, manual folder và upload thật. Không có phê duyệt thì báo “live gate not run”, không rollout tự động; không cleanup Drive nếu chưa duyệt. Xem [gate chi tiết](docs/operations.md#63-live-approval-gate--phê-duyệt-thao-tác-google-thật). OAuth app loại External ở trạng thái Testing có thể cấp refresh token hết hạn sau 7 ngày; Internal/Production cũng không bảo đảm token vĩnh viễn. Xem tài liệu Google setup và chính sách publishing/verification hiện hành trước khi dùng lâu dài.

</details>

### Chạy ứng dụng

<details>
<summary>Docker Desktop, phát triển, production và HTTPS qua tunnel</summary>

#### Docker Desktop: một nút Start / Stop cho cả app và tunnel

Xem [hướng dẫn Docker Desktop](docs/docker-desktop.md): chuẩn bị `.env` và thư mục `data`, chạy `docker compose build` rồi `docker compose up -d` một lần. Sau đó bật/tắt project **gdrive-team-uploader** bằng GUI Docker Desktop; mở tab **Logs** để lấy link public và **ADMIN URL**.

- `.env`: `ENABLE_CLOUDFLARE_TUNNEL=true` để tự mở Quick Tunnel và cập nhật `APP_ORIGIN` trong runtime; file `.env` trên host không bị sửa.
- Local-only: `ENABLE_CLOUDFLARE_TUNNEL=false`, `APP_ORIGIN=http://localhost:3000`; mở `http://localhost:3000/admin`.
- `./data` được giữ lại qua Stop/Start/rebuild. Tunnel đổi hostname thì phải đăng nhập và chia sẻ link lại; khi bật tunnel chỉ dùng origin HTTPS cho thao tác API.

#### Môi trường phát triển

Giữ `APP_ORIGIN=http://127.0.0.1:5173` cho cấu hình dev ở trên:

```bash
npm run dev
```

Lệnh này chạy đồng thời API qua `tsx watch` và frontend Vite:

- Frontend: `http://127.0.0.1:5173`
- Admin: `http://127.0.0.1:5173/admin`
- API: port `3000`; Vite proxy `/api` và `/health` đến `http://127.0.0.1:3000`.

Không dùng `APP_ORIGIN` port `3000` khi mở frontend ở port `5173`, nếu không các yêu cầu thay đổi dữ liệu sẽ bị từ chối. Nếu đổi port API, cần chỉnh cả proxy trong `vite.config.ts`. Cookie phiên luôn có cờ `Secure`; hãy dùng browser hỗ trợ cookie này trên loopback khi chạy HTTP cục bộ, hoặc thiết lập HTTPS phù hợp, không bỏ cờ bảo vệ để triển khai.

#### Build và chạy bản production

Trước khi chạy, đổi `APP_ORIGIN` trong `.env` thành origin thực tế, ví dụ `https://uploader.example.com`. Nếu chỉ thử bản build cục bộ trên port mặc định, dùng `http://127.0.0.1:3000`.

```bash
npm run build
npm start
```

Build tạo frontend trong `dist/web` và server trong `dist/server`. `npm start` chạy server đã build, phục vụ cả frontend và API trên port `3000` mặc định. Production cần HTTPS ở reverse proxy/TLS edge và `APP_ORIGIN` trùng với origin công khai. Restart process sau khi đổi env; dùng một instance với SQLite trên disk persistent (xem [operations](docs/operations.md)). Triển khai trên shared hosting cPanel/LiteSpeed cần thêm startup file và module native build riêng: xem [Deploy lên cPanel](docs/deploy-cpanel.md).

#### HTTPS local qua Cloudflare Tunnel

Dùng bản build ở port `3000` như trên, **không expose Vite dev server**. Nếu operator đã cài `cloudflared`, ở terminal thứ hai chạy:

```bash
cloudflared tunnel --url http://127.0.0.1:3000
```

- Lấy origin HTTPS thực tế do tunnel cấp, đặt `APP_ORIGIN=https://<assigned-host>.trycloudflare.com` (thay placeholder, không dấu `/` cuối), rồi dừng/khởi động lại `npm start`; giữ tunnel chạy. Named tunnel dùng hostname ổn định đã route tới cùng upstream port `3000`.
- Chỉ mở `<tunnel-origin>/admin`, đăng nhập lại và sao chép link từ origin này. Khi dùng tunnel origin, API không chấp nhận yêu cầu thay đổi dữ liệu từ origin loopback cũ. Tunnel phải chuyển cả frontend, `/api` và `/health` đến cùng app, giữ `Origin`, cookies và `no-store`; không bật cache API hoặc wildcard CORS.
- Không đổi/publish callback Desktop OAuth qua tunnel. File bytes vẫn đi trực tiếp browser → Google; tunnel không chứng minh Google CORS. Chạy lại browser/live gate được duyệt từ HTTPS origin mới.
- Quick Tunnel có thể đổi hostname khi chạy lại: cập nhật env, restart và chia sẻ lại link. Máy local/app/tunnel phải luôn chạy; đây là setup thử HTTPS có giám sát, không thay host persistent production. Xem [quy trình chi tiết song ngữ](docs/google-setup.md).

</details>

### Cách sử dụng

1. Mở `/admin`, đăng nhập bằng `ADMIN_PASSWORD`.
2. Trong **Tạo link mới**, giữ mặc định **Tự tạo thư mục con trong Team Uploads**, nhập tên, PIN tùy chọn (ít nhất 4 ký tự) và hạn mức mỗi file, rồi chọn **Tạo link chia sẻ**. Backend tạo/xác minh child trước khi công bố link; không cần Folder ID. Nếu dùng đích có sẵn, chọn **Nhập Folder ID / URL thủ công** và điền **Google Drive Folder ID / URL** của folder thuộc chủ OAuth, đã được cùng app cấp quyền. Manual không tạo folder hay fallback sang auto khi ID sai; Folder ID không phải permission, người gửi không được chọn đích.
3. Sao chép link `/s/<slug>` và gửi cho nhóm. Nếu dùng PIN, gửi PIN cho đúng người nhận.
4. Người gửi mở link, nhập tên/PIN, chọn ảnh hoặc video và giữ tab mở đến khi trạng thái xác nhận đã lưu vào Drive.

**Lưu ý vận hành:**

- PIN là tùy chọn. Bất kỳ ai có link không có PIN đều có thể vào gửi file; chỉ chia sẻ link cho người được phép.
- Đổi tên share không rename folder; deactivate/xóa share không xóa folder/file Drive. Share có lịch sử upload không xóa được; dùng deactivate. Không đổi destination của share qua cập nhật.
- Tạo link lỗi retryable: giữ tab, chờ nút **Thử lại tạo link** để gửi lại cùng key/payload/PIN. Folder có thể đã tồn tại khi request còn pending; backend phục hồi bằng saved ID, không tạo ID mới/xóa bù. Trước **Bắt đầu yêu cầu mới** hoặc sau reload (mất key UI), làm mới danh sách và kiểm Drive, không tạo lại mù hay xóa pending record. Không có tự recovery pending bằng timer; xem [runbook](docs/operations.md#62-phục-hồi-yêu-cầu-tạo-link--pending-recovery).
- Lần mở DB đầu tiên áp dụng migration 3 additive; backup trước rollout. Binary cũ schema 1/2 không đọc DB v3: rollback cần forward fix hoặc restore pre-migration backup được duyệt, mất write sau snapshot và không rollback Drive. Không drop bảng/idempotency records để downgrade.
- Tạm dừng/tiếp tục chỉ trong tab hiện tại; tải lại hoặc đóng tab không khôi phục hàng đợi/file đã chọn.
- Hủy dừng upload trong tab, nhưng không bảo đảm thu hồi ngay URL phiên Google đã cấp.
- URL phiên upload là bí mật có khả năng cấp quyền upload; không chia sẻ hoặc ghi log URL này.
- Giữ lại và sao lưu SQLite cùng các bí mật runtime theo quy trình bảo mật. Phiên đăng nhập nằm trong bộ nhớ; khởi động lại server sẽ yêu cầu đăng nhập/mở khóa lại.

### Kiểm tra và tài liệu

```bash
npm test
npm run typecheck
npm run lint
```

Các kiểm tra tự động trên không thay thế kiểm tra Google Drive/CORS thực tế.

- [Thiết lập Google Drive API và OAuth](docs/google-setup.md)
- [Hướng dẫn vận hành: biến môi trường, Docker, triển khai, sao lưu/phục hồi SQLite](docs/operations.md)

---

## English

[Highlights](#highlights-en) · [Quick start](#quick-start-en) · [Installation](#installation-and-configuration) · [Run the app](#run-the-application) · [Usage](#usage) · [Documentation](#documentation)

### Overview

**Gather** (repository `gdrive-team-uploader`) is a WeTransfer/Dropbox-style web app for collecting photos and videos in Google Drive. An Admin enters a campaign title to create a link; by default, the app **creates a separate child folder** under the configured parent (UI label “Team Uploads”), without pasting a Folder ID for every link. Manual Folder ID/URL entry and optional **PIN** protection remain available. Senders open the link, enter their name and the PIN if required, and upload without signing in to Google.

File bytes use **Google Drive Resumable Upload directly from the browser to Drive**. The backend authenticates users, issues upload sessions, and verifies completion; it does not proxy file content. This avoids making the application server a file-transfer bandwidth bottleneck, but Google API/storage limits and metadata-processing capacity still apply.

<a id="highlights-en"></a>

### Highlights

| | What's in Gather? |
| :---: | --- |
| 🚀 | **Original files, directly to Drive** via resumable uploads; the backend handles metadata and verifies completion. |
| 🎛️ | **Choose 1–4 concurrent uploads**, with 3 by default; pause, resume, retry, or cancel individual files in the current tab. |
| ⏱️ | **Per-file and batch progress**, confirmed-data speed, and estimated ETA; transferred bytes are distinct from verified files. |
| 🔗 | **Share links with optional PINs and per-file limits**; the API supports an expiry time (`expiresAt`), which the Admin form does not yet expose. |
| 📁 | **A separate automatic child folder for each new request**, or a valid manual Folder ID/URL for an existing destination. |
| 📡 | **Admin dashboard** for links, verified-upload statistics, live browser telemetry, and Drive folder-access status. |
| 🌓 | **Light, dark, or system theme** for senders and Admins. |
| 🔐 | **Backend-only OAuth**, a strict CSP, SQLite metadata storage, and encryption for stored upload session URLs. |

<a id="quick-start-en"></a>

### Quick start

1. **Prepare the environment:** use a supported Node.js version and persistent SQLite storage; run `npm install`, then `cp .env.example .env` — see [Prerequisites](#1-prerequisites).
2. **Configure secrets:** set the origin, Admin password, and two independent secrets in `.env` — see [Configure `.env`](#2-configure-env).
3. **Connect My Drive:** enable the Google Drive API, create a dedicated Desktop OAuth client, run the helper after the Drive owner's approval, then add OAuth/parent-folder values to `.env` — see [Set up Google Drive](#3-set-up-google-drive).
4. **Start the app:** choose [Docker Desktop](docs/docker-desktop.md) or `npm run dev` following the [run guide](#run-the-application); complete the approved live gate before rollout, not just automated checks.
5. **Create a link for your team:** open `/admin`, create a link, and let senders open `/s/<slug>` — see [Usage](#usage).

### Features and scope

- Admin page at `/admin`: sign in with the admin password, create and copy `/s/<slug>` links with a title, an automatic child folder or manual Folder ID/URL, optional PIN, and per-file size limit. Each new auto request gets a separate folder, even with the same title.
- Senders can drag and drop or select multiple photos/videos, view progress, pause, resume, retry, or cancel uploads in the current tab.
- Up to **50 files per selection** and **10 GiB per file**; Admins can set a lower per-link limit. The UI labels this “GB” but calculates GiB (`1,024³` bytes).
- Accepted MIME types: JPEG, PNG, GIF, WebP, AVIF, HEIC, HEIF; MP4, QuickTime/MOV, WebM, and Matroska/MKV. Arbitrary file types are not supported.
- Default browser transfers use **8 MiB chunks** and **3 concurrent uploads**, adjustable to **1–4**. Reducing concurrency does not stop files already running. The backend verifies the Drive file before confirming success.
- React/Vite frontend, Express/TypeScript backend, and SQLite metadata storage. OAuth credentials stay on the backend; the browser receives a session upload URL, not an OAuth token.

> The current scope is **My Drive folders owned by the connected OAuth account**, not Google Shared Drives. Editor access to another account’s folder is insufficient; sharing a personal folder with a Service Account does not provide personal My Drive ownership or storage quota.

### Installation and configuration

<details>
<summary>Detailed setup: prerequisites, environment variables, and Google OAuth</summary>

#### 1. Prerequisites

- Node.js **22.x starting at 22.22.2** or **24.x starting at 24.15.0**, with npm, as specified in `package.json`.
- A My Drive owner account, enabled Google Drive API, and a dedicated OAuth **Desktop app** client for the uploader. The local helper below obtains an offline refresh token for `https://www.googleapis.com/auth/drive.file`; do not use rclone or Service Account credentials.
- Writable, persistent storage for SQLite.

Run from the project root:

```bash
npm install
cp .env.example .env
```

#### 2. Configure `.env`

Replace every `<...>` placeholder below with your actual configuration:

```dotenv
APP_ORIGIN=http://127.0.0.1:5173
PORT=3000
DATABASE_PATH=./data/uploader.sqlite
DRIVE_FOLDER_ID=<owned-and-authorized-folder-id>

GOOGLE_CLIENT_ID=<oauth-client-id>
GOOGLE_CLIENT_SECRET=<oauth-client-secret>
GOOGLE_REFRESH_TOKEN=<offline-refresh-token>

ADMIN_PASSWORD=<unique-password-at-least-14-characters>
UPLOAD_URL_ENCRYPTION_KEY=<64-hex-characters>
SESSION_PEPPER=<independent-random-secret-at-least-32-bytes>
```

- `APP_ORIGIN` must exactly match the browser-facing origin, including scheme and any port, with **no path or trailing slash**. Production requires HTTPS; HTTP is only accepted for loopback hosts.
- `ADMIN_PASSWORD`: at least 14 characters; do not use it as a shared sender PIN.
- `UPLOAD_URL_ENCRYPTION_KEY`: exactly 32 bytes, encoded as 64 hex characters or canonical base64 for 32 bytes. It encrypts session upload URLs in SQLite.
- `SESSION_PEPPER`: an independent secret of at least 32 bytes. Do not reuse the encryption key or admin password.
- `DATABASE_PATH`: a persistent SQLite file path; runtime rejects `:memory:`.
- `DRIVE_FOLDER_ID` is required as the **auto-create parent and readiness folder**. The backend creates one direct child for each new auto request; “Team Uploads” is only a UI label, not a folder-name lookup. Both the parent and manual destinations must be OAuth-owner My Drive folders, same-app-authorized under `drive.file`, non-trashed, and writable. Changing it and restarting affects only new requests; existing links and pending requests retain their saved destination/parent.
- `PORT` is optional and defaults to `3000`. `UPLOADER_INSTANCE_ID` is optional and defaults to `team-uploader`; keep it stable for the same deployment.

Run this command **twice** and save the two different results as the encryption key and session pepper respectively:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Never commit `.env` or expose credentials/secrets through `VITE_*` variables, frontend code, logs, or screenshots. For the recommended OAuth flow, leave the `GOOGLE_SERVICE_ACCOUNT_*` values in `.env.example` empty; do not configure both authentication methods together.

#### 3. Set up Google Drive

Follow the [Google API/OAuth setup guide](docs/google-setup.md). Create a **Desktop app** client and keep its `installed` JSON outside the repo. Only after the Drive owner approves consent and new-folder creation, run the local helper:

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --create-folder "<approved-folder-name>" --confirm-create
```

The helper opens a browser, uses a loopback callback with PKCE/state, creates the **parent for auto campaigns** through this app, and checks ownership/write access; do not rerun it for every link. It writes `.env.google-setup` (ignored, mode `0600`) with the three OAuth values and `DRIVE_FOLDER_ID`, without printing tokens or overwriting existing output. Merge these into `.env`/runtime secrets in a private editor; the runtime does not automatically load the setup file. If output exists or folder creation is uncertain, inspect/archive output and review Drive before rerunning; never blindly retry creation.

With `drive.file`, knowing a Folder ID or opening a Drive URL **does not grant access**. Replacing the two creation flags with `--folder-id "<owned-and-app-authorized-folder-id>"` only checks an already-owned, **same-app-authorized** folder; it does not grant new access. This repo has no Google Picker flow: if an old folder outside app access is required, stop for a separate approved Picker task rather than widening the scope. Web client/OAuth Playground is a different manual flow, not a replacement for Desktop JSON in the helper; see the detailed guide.

After merging and completing configuration, run the read-only check:

```bash
npx tsx tools/google-bootstrap.ts
```

This checks parent ownership and the ability to add files; it does not perform OAuth consent, create folders/files, or **prove preallocated-ID auto creation or browser/CORS uploads**. Before rollout, obtain owner approval for a live gate from `APP_ORIGIN`: auto creation/same-key replay, correct child parent/owner, no new `anyone` grant, a manual folder, and real uploads. Without approval, report “live gate not run” and do not roll out automatically; Drive cleanup needs separate approval. See the [detailed gate](docs/operations.md#63-live-approval-gate--phê-duyệt-thao-tác-google-thật). External OAuth apps in Testing may receive refresh tokens that expire after 7 days; Internal/Production does not make tokens permanent either. Review the setup guide and Google's current publishing/verification policies before long-term use.

</details>

### Run the application

<details>
<summary>Docker Desktop, development, production, and HTTPS through a tunnel</summary>

#### Docker Desktop: one Start / Stop control for the app and tunnel

Follow the [Docker Desktop guide](docs/docker-desktop.md): prepare a private `.env` and writable `data` directory, then build and create the Compose project once. Use the **gdrive-team-uploader** project's GUI Start/Stop buttons afterward; the container **Logs** tab displays the public URL and **ADMIN URL**. Set `ENABLE_CLOUDFLARE_TUNNEL=true` to obtain a Quick Tunnel URL and override `APP_ORIGIN` at runtime without editing the host file. For local-only use, set it to `false` with `APP_ORIGIN=http://localhost:3000`. SQLite persists in `./data`; tunnel restarts can change the hostname and require signing in and sharing new links.

#### Development

Keep `APP_ORIGIN=http://127.0.0.1:5173` for the development configuration above:

```bash
npm run dev
```

This starts the API through `tsx watch` and the Vite frontend in parallel:

- Frontend: `http://127.0.0.1:5173`
- Admin: `http://127.0.0.1:5173/admin`
- API: port `3000`; Vite proxies `/api` and `/health` to `http://127.0.0.1:3000`.

Do not set `APP_ORIGIN` to port `3000` while browsing the frontend on port `5173`, or state-changing requests will be rejected. If you change the API port, update the proxy in `vite.config.ts` too. Session cookies always use `Secure`; for local HTTP, use a browser that supports these cookies on loopback, or set up suitable HTTPS. Do not weaken cookie protection for deployment.

#### Production build and start

First change `.env` to the actual browser-facing `APP_ORIGIN`, such as `https://uploader.example.com`. To try the built app locally on the default port, use `http://127.0.0.1:3000`.

```bash
npm run build
npm start
```

The build outputs the frontend to `dist/web` and the server to `dist/server`. `npm start` runs the built server, serving both the frontend and API on port `3000` by default. Production needs HTTPS at the reverse proxy/TLS edge and an `APP_ORIGIN` matching the public origin. Restart after environment changes; use one instance with SQLite on persistent disk (see [operations](docs/operations.md)). Deploying on cPanel/LiteSpeed shared hosting needs an extra startup file and a separately built native module: see [Deploying on cPanel](docs/deploy-cpanel.md).

#### Local HTTPS through Cloudflare Tunnel

Use the built app on port `3000` as above; **do not expose the Vite dev server**. If the operator already has `cloudflared` installed, run in a second terminal:

```bash
cloudflared tunnel --url http://127.0.0.1:3000
```

- Take the actual assigned HTTPS origin, set `APP_ORIGIN=https://<assigned-host>.trycloudflare.com` (replace the placeholder, no trailing slash), and stop/restart `npm start` while keeping the tunnel running. A named tunnel uses its stable hostname routed to the same port `3000` upstream.
- Open only `<tunnel-origin>/admin`, sign in again, and copy links from that origin. With a tunnel origin configured, state-changing API calls from the old loopback origin are rejected. Forward the frontend, `/api`, and `/health` to the same app, preserving `Origin`, cookies, and `no-store`; do not enable API caching or wildcard CORS.
- Do not change/publish the Desktop OAuth callback through the tunnel. File bytes still go directly browser → Google; a tunnel does not prove Google CORS works. Repeat the approved browser/live gate from the new HTTPS origin.
- A Quick Tunnel may change hostname after restart: update the environment, restart, and redistribute links. The local machine/app/tunnel must stay running; this is a supervised HTTPS test setup, not persistent production hosting. See the [detailed bilingual procedure](docs/google-setup.md).

</details>

### Usage

1. Open `/admin` and sign in using `ADMIN_PASSWORD`.
2. In **Tạo link mới**, keep the default **Tự tạo thư mục con trong Team Uploads** (automatic child folder), enter a title, optional PIN of at least four characters, and per-file limit, then select **Tạo link chia sẻ**. The backend creates/verifies the child before publishing the link; no Folder ID is needed. For an existing destination, select **Nhập Folder ID / URL thủ công** and enter **Google Drive Folder ID / URL** for an OAuth-owned, same-app-authorized folder. Manual mode does not create a folder or fall back to auto for invalid IDs. A Folder ID is not permission; senders cannot choose the destination.
3. Copy `/s/<slug>` and send it to your team. If using a PIN, provide it to the intended recipients.
4. Senders open the link, enter their name/PIN, select photos or videos, and keep the tab open until the app confirms that the files are saved to Drive.

**Operational notes:**

- PIN protection is optional. Anyone holding a link without a PIN can enter and submit files; distribute links only to authorized senders.
- Renaming a share does not rename its folder; deactivating/deleting a share does not delete Drive folders/files. Shares with upload history cannot be deleted; deactivate them instead. Share updates cannot change the destination.
- On retryable link-creation errors, keep the tab open and wait for **Thử lại tạo link** to resend the same key/payload/PIN. A pending request may already have a folder; backend recovery uses its saved ID, without allocating a replacement or compensating deletion. Before **Bắt đầu yêu cầu mới**, or after a reload loses the UI key, refresh the list and inspect Drive. Do not blindly recreate or delete pending records. No timer automatically resumes pending creation; see the [runbook](docs/operations.md#62-phục-hồi-yêu-cầu-tạo-link--pending-recovery).
- Opening the DB applies additive migration 3; back up before rollout. Old schema-1/2 binaries reject a v3 DB: rollback needs a forward fix or approved pre-migration restore, losing writes after the snapshot without rolling back Drive. Do not drop tables/idempotency records to downgrade.
- Pause/resume works only in the current tab. Reloading or closing it does not restore the queue or selected files.
- Cancellation stops the upload in the tab but does not guarantee immediate revocation of an already-issued Google session URL.
- Treat session upload URLs as secrets that grant upload capability; do not share or log them.
- Persist and back up SQLite and runtime secrets under a secure procedure. Authentication sessions are in memory; a server restart requires signing in/unlocking again.

### Checks and documentation

```bash
npm test
npm run typecheck
npm run lint
```

These automated checks do not replace a real Google Drive/browser CORS check.

- [Google Drive API and OAuth setup](docs/google-setup.md)
- [Operations guide: environment variables, Docker, deployment, SQLite backup/restore](docs/operations.md)

---

<a id="technology"></a>

## Công nghệ / Technology

| Thành phần / Layer | Công nghệ / Technology |
| --- | --- |
| Runtime | Node.js `^22.22.2` hoặc / or `^24.15.0`; Docker dùng / uses `24.15.0-bookworm-slim`. |
| Frontend | React **19.3.1**, Vite **8.3.5**, Tailwind CSS **4.3.4**. |
| Backend | Express **5.3.0**, TypeScript **7.0.2**; TypeScript dùng chung cả frontend / used across the frontend too. |
| Metadata | SQLite qua / via `better-sqlite3` **13.0.3**; cần disk persistent / persistent disk required. |
| File storage | Google Drive API **v3**, resumable upload trực tiếp / direct resumable uploads; OAuth scope `drive.file`. |
| Packaging | Docker multi-stage, Docker Compose; chạy một instance / single-instance deployment. |
| Checks | Vitest, Playwright, TypeScript, Oxlint; không thay thế live gate Google / do not replace the Google live gate. |

<a id="documentation"></a>

## Tài liệu / Documentation

### Thiết lập và vận hành / Setup and operations

| Tài liệu / Document | Nội dung / Contents |
| --- | --- |
| [Google Drive API & OAuth](docs/google-setup.md) | Thiết lập Desktop OAuth, quyền thư mục, kiểm tra và tunnel / Desktop OAuth, folder access, checks, and tunnels. |
| [Docker Desktop](docs/docker-desktop.md) | Bật/tắt app và Quick Tunnel, lưu dữ liệu / Start/stop the app and Quick Tunnel, data persistence. |
| [Deploy lên cPanel hosting](docs/deploy-cpanel.md) | Triển khai thực tế trên hosting cPanel/LiteSpeed: DNS, SSL, Node.js App, ba lỗi riêng của host và cách cập nhật / Real deployment on cPanel/LiteSpeed hosting: DNS, SSL, Node.js App, three host-specific failures, and updates. |
| [Operations runbook](docs/operations.md) | Biến môi trường, triển khai, pending recovery, live gate và backup/restore / Configuration, deployment, pending recovery, live gate, and backup/restore. |
| [Rclone migration](docs/rclone-migration.md) | Runbook di chuyển dữ liệu cũ và các bước cần phê duyệt / Legacy-data migration and approval gates. |
| [GitHub publication](docs/github-publishing.md) | Kiểm kê, secret scan và quy trình xuất bản cần phê duyệt / Inventory, secret scanning, and approval-gated publication. |
| [Mockup thiết kế Gather / Gather design mockups](docs/design/gather-redesign/index.html) | Trang HTML tổng hợp bốn màn hình thiết kế, không phải app đang chạy / HTML index of four design mockups, not the running app. Mở local / Open locally. |

<details>
<summary>Báo cáo kỹ thuật, bảo mật và QA / Technical, security, and QA reports</summary>

Các báo cáo ghi nhận phạm vi và thời điểm kiểm tra riêng; không phải cam kết mọi gate hiện tại đã đạt. / Each report records its own scope and test snapshot; it is not a claim that all current gates pass.

- [Security review & threat model](docs/security-review.md)
- [Setup / deployment QA](docs/setup-qa-report.md)
- [Upload E2E root-cause analysis](docs/upload-e2e-root-cause.md)
- [Gather 2.0 QA / acceptance](docs/v2-qa-report.md)
- [Auto-subfolder QA](docs/auto-subfolder-qa-report.md)
- [Đối chiếu thiết kế / Design-alignment report](docs/match-design-100-report.md)

</details>

[↑ Về đầu / Back to top](#top) · [Tiếng Việt](#tiếng-việt) · [English](#english)
