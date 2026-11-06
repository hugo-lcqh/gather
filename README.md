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
| Nhập tên, mở khóa bằng PIN nếu có. / Enter a name and a PIN when required. | Tạo không gian nhận file, chọn tài khoản và thư mục đích. / Create a collection link and choose its account and folder. |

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

**Nhiều tài khoản Google / Multiple Google accounts**

| Sáng / Light | Tối / Dark |
| :---: | :---: |
| <img src="docs/images/google-accounts.png" width="440" alt="Tab Tài khoản Google giao diện sáng: thẻ tài khoản, dung lượng, trạng thái và ứng dụng OAuth / Light Google accounts tab with account cards, quota, status and the OAuth app panel"> | <img src="docs/images/google-accounts-dark.png" width="440" alt="Tab Tài khoản Google giao diện tối / Dark Google accounts tab"> |

*Kết nối tối đa 10 tài khoản, đặt mặc định, kiểm tra, tắt hoặc kết nối lại khi cần cấp quyền lại. / Connect up to 10 accounts; set a default, check, disable, or reconnect accounts that need reauthorization.*

| Thiết lập lần đầu / First-run setup | Chọn tài khoản khi tạo link / Pick an account per link | Chuyển tài khoản / Switch account |
| :---: | :---: | :---: |
| <img src="docs/images/google-setup.png" width="290" alt="Hướng dẫn 3 bước trong Google Cloud Console và form lưu tệp JSON ứng dụng Web / Three Cloud Console steps and the Web client JSON form"> | <img src="docs/images/admin-link-account.png" width="290" alt="Form tạo link với thẻ chọn tài khoản lưu và dòng Lưu vào trên mỗi link / Create-link form with account cards and a storage line per link"> | <img src="docs/images/admin-switch-account.png" width="290" alt="Hộp thoại chuyển tài khoản lưu cho một link / Dialog to switch a link's storage account"> |
| Dán hoặc thả tệp JSON, không cần sửa env hay khởi động lại. / Paste or drop the JSON file; no env edit or restart. | Mỗi link lưu vào một tài khoản, mặc định được chọn sẵn. / Each link stores into one account; the default is preselected. | File mới vào tài khoản mới; file cũ giữ nguyên. / New files go to the new account; existing files stay put. |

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

**Gather** (repository `gdrive-team-uploader`) là ứng dụng web nhận ảnh và video vào Google Drive theo phong cách WeTransfer/Dropbox. Admin nhập tên chiến dịch để tạo link; app **tự tạo một thư mục con riêng** dưới root của tài khoản được chọn/default (**Gather Uploads** cho tài khoản DB, `DRIVE_FOLDER_ID` cho legacy `env`), không cần dán Folder ID cho mỗi link. Legacy `env` vẫn có tùy chọn Folder ID/URL thủ công; mọi link có thể đặt **mã PIN**. Người gửi chỉ cần mở link, nhập tên và PIN nếu được yêu cầu; không cần đăng nhập Google.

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
3. **Kết nối My Drive:** sau khi khởi chạy, mở tab **Tài khoản Google** (`/admin/google`), làm theo hướng dẫn Google Cloud và **Lưu ứng dụng Web** bằng tệp JSON, JSON dán hoặc **Mã & bí mật**, cùng mật khẩu quản trị hiện tại. Chọn **Kết nối tài khoản Google** sau khi owner duyệt. Legacy Desktop/env là tùy chọn — xem [Cấu hình Google Drive](#3-cấu-hình-google-drive).
4. **Khởi chạy:** chọn [Docker Desktop](docs/docker-desktop.md) hoặc `npm run dev` theo [hướng dẫn chạy](#chạy-ứng-dụng); trước rollout phải hoàn tất live gate được phê duyệt, không chỉ kiểm tra tự động.
5. **Tạo link, gửi cho nhóm:** mở `/admin`, tạo link rồi để người gửi mở `/s/<slug>` — xem [Cách sử dụng](#cách-sử-dụng).

### Tính năng và phạm vi

- Admin có ba tab: **Link chia sẻ** (`/admin`), **Hoạt động** (`/admin/activity`) và **Tài khoản Google** (`/admin/google`). Đăng nhập bằng mật khẩu quản trị; tab Link chia sẻ tạo và sao chép link `/s/<slug>` với tên link, thẻ radio **Lưu vào tài khoản**, thư mục con tự động hoặc Folder ID/URL thủ công cho legacy `env`, PIN tùy chọn và hạn mức mỗi file. Mỗi yêu cầu auto mới có folder riêng dù trùng tên.
- Tab **Tài khoản Google** hỗ trợ tối đa 10 tài khoản Google DB qua Web OAuth. Mỗi thẻ hiển thị trạng thái, dung lượng, số link và các thao tác **Kiểm tra**, **★ Đặt mặc định**, **Kết nối lại**, **Tắt tài khoản** / **Bật lại**, **Xóa tài khoản** theo trạng thái; khối **Ứng dụng OAuth** quản lý cấu hình Web client. Mỗi tài khoản có root **Gather Uploads**; **Chuyển tài khoản** trên link chỉ đổi nơi nhận upload mới, giữ đích file cũ/upload đang chạy. Xem [hướng dẫn tab và API nâng cao](docs/google-setup.md#21-thiết-lập-web-oauth-qua-adminapi).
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
- Tài khoản chủ My Drive, Google Drive API đã bật và OAuth client **Web application** cho kết nối nhiều tài khoản; Desktop helper là lựa chọn legacy `env`. Dùng đúng scope `https://www.googleapis.com/auth/drive.file`, không dùng credential rclone hoặc Service Account.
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
# Google credentials are optional for first-run setup; omit unused variables.

ADMIN_PASSWORD=<unique-password-at-least-14-characters>
UPLOAD_URL_ENCRYPTION_KEY=<64-hex-characters>
SESSION_PEPPER=<independent-random-secret-at-least-32-bytes>
```

- `APP_ORIGIN` phải đúng origin mà người dùng mở trong browser, gồm scheme và port nếu có, **không có path hoặc dấu `/` cuối**. Production bắt buộc HTTPS; HTTP chỉ được chấp nhận cho loopback.
- `ADMIN_PASSWORD`: tối thiểu 14 ký tự, không dùng làm PIN chia sẻ cho người gửi.
- `UPLOAD_URL_ENCRYPTION_KEY`: khóa đúng 32 byte, hex 64 ký tự hoặc base64 chuẩn; mã hóa URL upload, refresh token DB, Web client secret và OAuth verifier. Giữ ổn định và backup riêng; không có CLI rotate/re-encrypt. Mất key không khôi phục capability cũ bằng token mới — xem [recovery](docs/operations.md#64-tài-khoản-khóa-và-phục-hồi--accounts-keys-and-recovery).
- `SESSION_PEPPER`: bí mật độc lập, tối thiểu 32 byte. Không dùng lại encryption key hoặc mật khẩu Admin.
- `DATABASE_PATH`: đường dẫn SQLite persistent; runtime không chấp nhận `:memory:`.
- Google env **không bắt buộc để startup/admin setup**. Bỏ hẳn biến chưa dùng, không để rỗng: nếu dùng legacy `env`, cung cấp đầy đủ `DRIVE_FOLDER_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`; cấu hình một phần/sai vẫn fail startup. `DRIVE_FOLDER_ID` là parent/root probe của **env**, không phải root tài khoản DB. Parent/manual phải thuộc owner và cùng app được cấp `drive.file`; đổi env/restart không retarget link/pending cũ.
- `GOOGLE_WEB_CLIENT_ID` + `GOOGLE_WEB_CLIENT_SECRET` là cặp tùy chọn, khác Desktop credentials. Khi có, cặp env ưu tiên DB, chỉ đọc trong tab **Tài khoản Google** và khóa PUT client (`OAUTH_CLIENT_FROM_ENV`); hoặc bỏ cả hai để lưu Web client qua tab này (API là tùy chọn nâng cao). Không có account vẫn có thể health ready để setup, không có nghĩa đã upload được.
- `PORT` là tùy chọn, mặc định `3000`. `UPLOADER_INSTANCE_ID` là tùy chọn, mặc định `team-uploader`; giữ ID này ổn định cho cùng deployment.

Để tạo encryption key và session pepper, chạy lệnh sau **hai lần**, lưu hai kết quả khác nhau vào hai biến tương ứng:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Không commit `.env`, không đưa credentials hoặc các bí mật trên vào `VITE_*`, frontend, log hay ảnh chụp. Sau khi copy `.env.example`, **xóa/comment các dòng `GOOGLE_SERVICE_ACCOUNT_*`**, không chỉ để giá trị rỗng. Với Web-only setup, xóa/comment cả bốn dòng legacy Google; runtime coi biến có mặt nhưng rỗng là cấu hình được cung cấp, không phải chưa cấu hình. Không cấu hình đồng thời OAuth và Service Account.

#### 3. Cấu hình Google Drive

Làm theo [hướng dẫn thiết lập Google API/OAuth](docs/google-setup.md). Mở tab **Tài khoản Google** (`/admin/google`); khi chưa cấu hình, tab hướng dẫn ba bước Google Cloud: chọn đúng project (cùng project với Desktop cũ nếu có) và bật Drive API; chọn consent **External**, chỉ thêm `drive.file`, **Publish app → Production**; tạo **Web application** và dùng **Sao chép URI** để đăng ký chính xác `<APP_ORIGIN>/api/admin/google/callback`. Bước 4 **Lưu ứng dụng Web**: thả/chọn **Tệp JSON** `web` (tối đa 16 KiB), dán vào **Nội dung JSON của ứng dụng Web**, hoặc chọn **Mã & bí mật**; nhập **Mật khẩu quản trị hiện tại** rồi **Lưu cấu hình**. Chọn **Kết nối tài khoản Google** sau khi owner duyệt consent; app tự mở Google và quay về tab **Tài khoản Google** sau callback. Mỗi tài khoản mới có root **Gather Uploads**; lần mở admin đầu tiên không cần env Google, lưu client không cần restart. Testing có thể hết refresh token sau 7 ngày. Xem [hướng dẫn đầy đủ và API nâng cao](docs/google-setup.md#21-thiết-lập-web-oauth-qua-adminapi).

**Tùy chọn legacy `env`:** tạo client **Desktop app**, giữ JSON `installed` ngoài repo. Chỉ sau khi chủ Drive duyệt consent và tạo parent mới, chạy helper local:

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --create-folder "<approved-folder-name>" --confirm-create
```

Helper mở browser, dùng callback loopback với PKCE/state, tạo **parent dùng chung cho các chiến dịch auto** bằng chính app rồi kiểm tra ownership/quyền ghi; không chạy lại helper cho mỗi link. Nó ghi `.env.google-setup` (ignored, quyền `0600`) gồm ba giá trị OAuth và `DRIVE_FOLDER_ID`, không in token và không ghi đè output có sẵn. Nhập các giá trị vào `.env`/runtime secret store bằng editor riêng tư; runtime không tự nạp file setup. Nếu output đã tồn tại hoặc kết quả tạo folder chưa chắc chắn, kiểm tra/cất output và Drive trước khi chạy lại; không retry create mù.

Với scope `drive.file`, biết Folder ID hoặc mở URL Drive **không cấp quyền**. Chế độ `--folder-id "<owned-and-app-authorized-folder-id>"` thay cho hai cờ tạo mới chỉ kiểm tra folder đã thuộc chủ OAuth và được **cùng app** cấp quyền; không cấp quyền mới. Repo chưa có Google Picker: nếu bắt buộc dùng folder cũ ngoài quyền app, dừng để duyệt task Picker riêng, không mở rộng scope. Web OAuth trong admin là luồng riêng, không thay JSON Desktop cho helper; không cần OAuth Playground.

Chỉ với legacy `env`, sau khi merge cấu hình, chạy kiểm tra chỉ đọc (tài khoản DB dùng **Kiểm tra** trong tab **Tài khoản Google** sau phê duyệt; API account check là tùy chọn nâng cao):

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

1. Mở `/admin`, đăng nhập bằng `ADMIN_PASSWORD`. Dùng tab **Tài khoản Google** để thiết lập/kết nối Drive và tab **Hoạt động** để theo dõi upload.
2. Trong **Tạo link mới** của tab **Link chia sẻ**, chọn thẻ radio tài khoản đang hoạt động ở **Lưu vào tài khoản**, giữ **Tạo thư mục mới**, nhập tên, PIN tùy chọn (ít nhất 4 ký tự) và hạn mức mỗi file, rồi chọn **Tạo link chia sẻ**. Backend tạo/xác minh child trước khi công bố link; không cần Folder ID. Chỉ với legacy `env`, có thể chọn **Dùng thư mục có sẵn** và điền **Google Drive Folder ID / URL** của folder thuộc chủ OAuth, đã được cùng app cấp quyền. Manual không tạo folder hay fallback sang auto khi ID sai; Folder ID không phải permission, người gửi không được chọn đích.
3. Sao chép link `/s/<slug>` và gửi cho nhóm. Nếu dùng PIN, gửi PIN cho đúng người nhận. Khi có tài khoản khác đang hoạt động, chọn **Chuyển tài khoản** trên link, chọn thẻ tài khoản đích ở **File mới sẽ vào** rồi xác nhận **Chuyển tài khoản**; file cũ và upload đang chạy vẫn ở tài khoản cũ.
4. Người gửi mở link, nhập tên/PIN, chọn ảnh hoặc video và giữ tab mở đến khi trạng thái xác nhận đã lưu vào Drive.

**Lưu ý vận hành:**

- PIN là tùy chọn. Bất kỳ ai có link không có PIN đều có thể vào gửi file; chỉ chia sẻ link cho người được phép.
- Đổi tên share không rename folder; deactivate/xóa share không xóa folder/file Drive. Share có lịch sử upload không xóa được; dùng deactivate. Dùng **Chuyển tài khoản** để đổi nơi nhận file mới; PATCH không đổi destination. Tùy chọn nâng cao: API chuyển account riêng dùng `{ accountId, expectedAccountId }`, không có requestId/ledger. Refresh khi `409 SHARE_ACCOUNT_CHANGED`; crash/race có thể để lại folder rỗng. File cũ và upload đã admit giữ account/folder cũ.
- Tạo link lỗi retryable: giữ tab, chờ nút **Thử lại tạo link** để gửi lại cùng key/payload/PIN. Folder có thể đã tồn tại khi request còn pending; backend phục hồi bằng saved ID, không tạo ID mới/xóa bù. Trước **Bắt đầu yêu cầu mới** hoặc sau reload (mất key UI), làm mới danh sách và kiểm Drive, không tạo lại mù hay xóa pending record. Không có tự recovery pending bằng timer; xem [runbook](docs/operations.md#62-phục-hồi-yêu-cầu-tạo-link--pending-recovery).
- Lần mở DB đầu tiên áp dụng migration 4 additive; deployment cần đủ `server/schema.sql`, `schema-v2.sql`, `schema-v3.sql`, `schema-v4.sql` (cPanel: `gather/server/`). **Backup SQLite nhất quán gồm WAL trước nâng cấp** bằng lệnh backup trong [operations §7](docs/operations.md#7-backup--restore-sqlite--disaster-recovery), không copy riêng live main DB. Binary cũ đến v3 từ chối v4: restore pre-migration backup đã validate vào directory/volume mới **trước khi start binary cũ**, hoặc forward fix; mất write sau snapshot, không rollback Drive. Không drop bảng/sửa version để downgrade.
- Tạm dừng/tiếp tục chỉ trong tab hiện tại; tải lại hoặc đóng tab không khôi phục hàng đợi/file đã chọn.
- Hủy dừng upload trong tab, nhưng không bảo đảm thu hồi ngay URL phiên Google đã cấp.
- URL phiên upload là bí mật có khả năng cấp quyền upload; không chia sẻ hoặc ghi log URL này.
- **D1: Gather giả định một tiến trình Node**; không nhiều Passenger/PM2 worker hay rolling overlap. Account/client/OAuth state ở SQLite không làm sessions/HTTP/allocation limiter/telemetry thành shared state. Restart làm admin đăng xuất như trước, sender phải mở khóa lại; telemetry best-effort không chứng minh file hoàn tất.
- Root `provisioning` chỉ phục hồi bằng reconnect cùng Google account, không có maintenance recovery. Disabled/needs_reauth không fallback sang account khác. DELETE bị chặn khi còn share (kể cả inactive) hoặc upload dở; khi được phép, xóa mềm/purge token rồi revoke best-effort (`{ revoked }`), giữ lịch sử/root. Revoke có thể ảnh hưởng cùng owner/project kể cả Desktop/env; xem [runbook recovery](docs/operations.md#64-tài-khoản-khóa-và-phục-hồi--accounts-keys-and-recovery).
- Giữ và sao lưu SQLite cùng secrets theo quy trình bảo mật; backup DB chứa token/Web secret/verifier **đã mã hóa**, vẫn là dữ liệu nhạy cảm. Key/pepper/runtime credentials phải được giữ riêng, không log hay đưa vào frontend.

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

**Gather** (repository `gdrive-team-uploader`) is a WeTransfer/Dropbox-style web app for collecting photos and videos in Google Drive. An Admin enters a campaign title; the app **creates a separate child folder** under the selected/default account root (**Gather Uploads** for DB accounts, `DRIVE_FOLDER_ID` for legacy `env`), without pasting a Folder ID per link. Legacy `env` also supports manual Folder ID/URL entry; all links support optional **PIN** protection. Senders open the link, enter their name/PIN if required, and upload without signing in to Google.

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
3. **Connect My Drive:** after starting the app, open **Tài khoản Google** (Google accounts, `/admin/google`), follow the Google Cloud guide, and use **Lưu ứng dụng Web** (save Web application) with a JSON file, pasted JSON, or **Mã & bí mật** (ID & secret), plus the current admin password. Select **Kết nối tài khoản Google** (connect Google account) after owner approval. Legacy Desktop/env is optional — see [Set up Google Drive](#3-set-up-google-drive).
4. **Start the app:** choose [Docker Desktop](docs/docker-desktop.md) or `npm run dev` following the [run guide](#run-the-application); complete the approved live gate before rollout, not just automated checks.
5. **Create a link for your team:** open `/admin`, create a link, and let senders open `/s/<slug>` — see [Usage](#usage).

### Features and scope

- Admin has three tabs: **Link chia sẻ** (share links, `/admin`), **Hoạt động** (activity, `/admin/activity`), and **Tài khoản Google** (Google accounts, `/admin/google`). Sign in with the admin password; the share-links tab creates and copies `/s/<slug>` links with a title, **Lưu vào tài khoản** (save to account) radio cards, an automatic child folder or manual Folder ID/URL for legacy `env`, optional PIN, and per-file size limit. Each new auto request gets a separate folder, even with the same title.
- **Tài khoản Google** supports up to 10 DB Google accounts via Web OAuth. Each card shows status, storage, link count, and status-dependent **Kiểm tra** (check), **★ Đặt mặc định** (set default), **Kết nối lại** (reconnect), **Tắt tài khoản** / **Bật lại** (disable / re-enable), and **Xóa tài khoản** (delete) actions; **Ứng dụng OAuth** manages the Web client configuration. Each account has a **Gather Uploads** root; a link's **Chuyển tài khoản** (switch account) changes new-upload destinations only, retaining old-file/in-flight-upload destinations. See the [tab guide and advanced API](docs/google-setup.md#21-set-up-web-oauth-through-adminapi).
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
- My Drive owner accounts, enabled Google Drive API, and an OAuth **Web application** client for multi-account connection; the Desktop helper is an optional legacy `env` path. Use exactly `https://www.googleapis.com/auth/drive.file`, never rclone or Service Account credentials.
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
# Google credentials are optional for first-run setup; omit unused variables.

ADMIN_PASSWORD=<unique-password-at-least-14-characters>
UPLOAD_URL_ENCRYPTION_KEY=<64-hex-characters>
SESSION_PEPPER=<independent-random-secret-at-least-32-bytes>
```

- `APP_ORIGIN` must exactly match the browser-facing origin, including scheme and any port, with **no path or trailing slash**. Production requires HTTPS; HTTP is only accepted for loopback hosts.
- `ADMIN_PASSWORD`: at least 14 characters; do not use it as a shared sender PIN.
- `UPLOAD_URL_ENCRYPTION_KEY`: exactly 32 bytes, encoded as 64 hex characters or canonical base64; encrypts upload URLs, DB refresh tokens, Web client secrets and OAuth verifiers. Keep it stable and backed up separately; there is no rotation/re-encryption CLI. New tokens cannot recover old encrypted capabilities after key loss — see [recovery](docs/operations.md#64-tài-khoản-khóa-và-phục-hồi--accounts-keys-and-recovery).
- `SESSION_PEPPER`: an independent secret of at least 32 bytes. Do not reuse the encryption key or admin password.
- `DATABASE_PATH`: a persistent SQLite file path; runtime rejects `:memory:`.
- Google env is **not required for startup/admin setup**. Omit unused variables entirely, not empty values: legacy `env` requires the complete `DRIVE_FOLDER_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` set; partial/invalid configuration still fails startup. `DRIVE_FOLDER_ID` is the **env** parent/root probe, not a DB account root. Parent/manual folders must be owned and same-app-authorized under `drive.file`; environment changes/restarts never retarget existing links/pending requests.
- `GOOGLE_WEB_CLIENT_ID` + `GOOGLE_WEB_CLIENT_SECRET` are an optional pair, distinct from Desktop credentials. When supplied, env overrides DB, is read-only in **Tài khoản Google**, and locks client PUT (`OAUTH_CLIENT_FROM_ENV`); otherwise omit both and save the Web client through that tab (the API is an advanced option). Health may be ready with no accounts for setup; this does not mean uploads are configured.
- `PORT` is optional and defaults to `3000`. `UPLOADER_INSTANCE_ID` is optional and defaults to `team-uploader`; keep it stable for the same deployment.

Run this command **twice** and save the two different results as the encryption key and session pepper respectively:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Never commit `.env` or expose credentials/secrets through `VITE_*`, frontend code, logs, or screenshots. After copying `.env.example`, **remove/comment the `GOOGLE_SERVICE_ACCOUNT_*` lines**, not just their values. For Web-only setup, remove/comment all four legacy Google lines too: the runtime treats present-but-empty variables as supplied configuration, not absence. Never configure OAuth and Service Account together.

#### 3. Set up Google Drive

Follow the [Google API/OAuth setup guide](docs/google-setup.md). Open **Tài khoản Google** (`/admin/google`); when unconfigured, it guides you through three Google Cloud steps: select the correct project (the same project as the old Desktop client, if present) and enable Drive API; choose **External** consent, add only `drive.file`, and **Publish app → Production**; create a **Web application** and use **Sao chép URI** (copy URI) to register exactly `<APP_ORIGIN>/api/admin/google/callback`. Step 4, **Lưu ứng dụng Web**: drop/select a `web` **Tệp JSON** (JSON file, up to 16 KiB), paste into **Nội dung JSON của ứng dụng Web** (Web application JSON content), or choose **Mã & bí mật** (ID & secret); enter **Mật khẩu quản trị hiện tại** (current admin password) and select **Lưu cấu hình** (save configuration). Select **Kết nối tài khoản Google** after owner approval for consent; the app opens Google and returns to **Tài khoản Google** after the callback. Each new account gets a **Gather Uploads** root; first-run admin needs no Google env, and saving the client needs no restart. Testing refresh tokens may expire after seven days. See the [full guide and advanced API](docs/google-setup.md#21-set-up-web-oauth-through-adminapi).

**Optional legacy `env`:** create a **Desktop app** client and keep its `installed` JSON outside the repo. Only after owner approval for consent and a new parent, run the local helper:

```bash
npx tsx tools/google-connect.ts --client-json "/private/path/desktop-client.json" --create-folder "<approved-folder-name>" --confirm-create
```

The helper opens a browser, uses a loopback callback with PKCE/state, creates the **parent for auto campaigns** through this app, and checks ownership/write access; do not rerun it for every link. It writes `.env.google-setup` (ignored, mode `0600`) with the three OAuth values and `DRIVE_FOLDER_ID`, without printing tokens or overwriting existing output. Merge these into `.env`/runtime secrets in a private editor; the runtime does not automatically load the setup file. If output exists or folder creation is uncertain, inspect/archive output and review Drive before rerunning; never blindly retry creation.

With `drive.file`, knowing a Folder ID or opening a Drive URL **does not grant access**. Replacing the two creation flags with `--folder-id "<owned-and-app-authorized-folder-id>"` only checks an already-owned, **same-app-authorized** folder; it does not grant new access. This repo has no Google Picker flow: if an old folder outside app access is required, stop for a separate approved Picker task rather than widening the scope. Admin Web OAuth is a separate flow, not a replacement for Desktop JSON in the helper; OAuth Playground is not required.

For legacy `env` only, after merging configuration, run the read-only check (DB accounts use **Kiểm tra** in **Tài khoản Google** after approval; the account-check API is an advanced option):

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

1. Open `/admin` and sign in using `ADMIN_PASSWORD`. Use **Tài khoản Google** to configure/connect Drive and **Hoạt động** to monitor uploads.
2. In **Tạo link mới** (create a new link) on **Link chia sẻ**, select an active account's radio card under **Lưu vào tài khoản**, keep **Tạo thư mục mới** (create a new folder), enter a title, optional PIN of at least four characters, and per-file limit, then select **Tạo link chia sẻ** (create share link). The backend creates/verifies the child before publishing the link; no Folder ID is needed. Only for legacy `env`, you can select **Dùng thư mục có sẵn** (use an existing folder) and enter **Google Drive Folder ID / URL** for an OAuth-owned, same-app-authorized folder. Manual mode does not create a folder or fall back to auto for invalid IDs. A Folder ID is not permission; senders cannot choose the destination.
3. Copy `/s/<slug>` and send it to your team. If using a PIN, provide it to the intended recipients. When another active account is available, select the link's **Chuyển tài khoản**, select a destination card under **File mới sẽ vào** (new files will go to), then confirm **Chuyển tài khoản**; old files and in-flight uploads stay in the old account.
4. Senders open the link, enter their name/PIN, select photos or videos, and keep the tab open until the app confirms that the files are saved to Drive.

**Operational notes:**

- PIN protection is optional. Anyone holding a link without a PIN can enter and submit files; distribute links only to authorized senders.
- Renaming a share does not rename its folder; deactivating/deleting it never deletes Drive data. Shares with upload history cannot be deleted; deactivate instead. Use **Chuyển tài khoản** to change where new files go; PATCH cannot retarget. Advanced option: the separate switch API uses `{ accountId, expectedAccountId }`, without requestId/ledger. Refresh on `409 SHARE_ACCOUNT_CHANGED`; crashes/races may leave empty folders. Old files/admitted uploads retain the old account/folder.
- On retryable link-creation errors, keep the tab open and wait for **Thử lại tạo link** to resend the same key/payload/PIN. A pending request may already have a folder; backend recovery uses its saved ID, without allocating a replacement or compensating deletion. Before **Bắt đầu yêu cầu mới**, or after a reload loses the UI key, refresh the list and inspect Drive. Do not blindly recreate or delete pending records. No timer automatically resumes pending creation; see the [runbook](docs/operations.md#62-phục-hồi-yêu-cầu-tạo-link--pending-recovery).
- Opening the DB applies additive migration 4; deployments need `server/schema.sql`, `schema-v2.sql`, `schema-v3.sql`, `schema-v4.sql` (cPanel: `gather/server/`). **Take a WAL-consistent SQLite backup before upgrading** using [operations §7](docs/operations.md#7-backup--restore-sqlite--disaster-recovery), never a live main-file-only copy. Old binaries supporting at most v3 reject v4: restore a validated pre-migration snapshot into a new directory/volume **before starting the old binary**, or forward-fix. Restore loses later writes, not Drive data; never drop tables/edit versions to downgrade.
- Pause/resume works only in the current tab. Reloading or closing it does not restore the queue or selected files.
- Cancellation stops the upload in the tab but does not guarantee immediate revocation of an already-issued Google session URL.
- Treat session upload URLs as secrets that grant upload capability; do not share or log them.
- **D1: Gather assumes one Node process**; no multiple Passenger/PM2 workers or overlapping rolling releases. SQLite-backed account/client/OAuth state does not share sessions/HTTP/allocation limits/telemetry. Restart signs admins out as before; senders must unlock again. Best-effort telemetry is not proof of completion.
- Recover `provisioning` roots only by reconnecting the same Google account, never maintenance recovery. Disabled/needs_reauth accounts never fall back. DELETE is blocked by any share (including inactive) or unfinished upload; otherwise it soft-deletes/purges tokens then revokes best-effort (`{ revoked }`), retaining history/root. Revocation may affect the same owner/project, including Desktop/env; see [recovery](docs/operations.md#64-tài-khoản-khóa-và-phục-hồi--accounts-keys-and-recovery).
- Persist/back up SQLite and runtime secrets securely; DB backups include **encrypted** tokens/Web secrets/verifiers and remain sensitive. Keep matching key/pepper/runtime credentials separately, never in logs or the frontend.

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
| [Google Drive API & OAuth](docs/google-setup.md) | Thiết lập qua tab Tài khoản Google, API nâng cao, legacy Desktop tùy chọn, quyền thư mục và live gate / Setup through the Google accounts tab, advanced API, optional legacy Desktop, folder access, and live gates. |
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
