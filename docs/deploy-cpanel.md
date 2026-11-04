# Deploy Gather lên cPanel hosting / Deploying Gather on cPanel hosting

Tài liệu này ghi lại cách Gather đang chạy production tại `https://gather.hugolabs.site` trên hosting cPanel của xVPS (CloudLinux 8, LiteSpeed, cPanel 134, Node.js Selector, Node 22.23.4), kèm ba lỗi riêng của loại host này và cách xử lý. Không chứa secret; mọi giá trị nhạy cảm do operator tự nhập trong cPanel. Xem [Operations runbook](operations.md) cho cấu hình runtime chung. / This document records how Gather runs in production at `https://gather.hugolabs.site` on xVPS cPanel hosting (CloudLinux 8, LiteSpeed, cPanel 134, Node.js Selector, Node 22.23.4), plus the three host-specific failures and their fixes. It contains no secrets; the operator enters sensitive values in cPanel. See the [Operations runbook](operations.md) for general runtime configuration.

**Phạm vi / Scope:** một instance duy nhất, SQLite trên disk của tài khoản hosting (WAL). Đã kiểm tra: khởi động app, trang chủ HTTP 200, HTTPS hợp lệ (Let's Encrypt), API admin trả 401 khi chưa đăng nhập; operator xác nhận đăng nhập admin và upload hoạt động. Không phải bằng chứng cho host khác. / One instance only, SQLite on the hosting account's disk (WAL). Verified: app start, home page HTTP 200, valid HTTPS (Let's Encrypt), admin API returns 401 when signed out; the operator confirmed admin sign-in and uploads work. Not evidence for other hosts.

---

# Tiếng Việt

## 1. Chọn gói hosting

- Yêu cầu: Node.js Selector có Node `22.22.2+` hoặc `24.15.0+` (theo `package.json`), SSH/Terminal trong cPanel, subdomain riêng, Docker trên máy dev để build module native (mục 6.2).
- Dung lượng: `node_modules` bản production khoảng 342 MB (đã đo bằng `npm ci --omit=dev`), nhưng NPM Install của cPanel cài cả dev dependencies (khoảng 530 MB). Gói **500 MB không đủ**; **1 GB** chạy được nhưng sát; **2 GB** là mức khuyến nghị. CPU/RAM các gói 500 MB–2 GB giống nhau (2 core/2 GB).
- File người gửi upload đi **thẳng từ trình duyệt lên Google Drive**, không đi qua hosting, nên băng thông và dung lượng hosting không phụ thuộc kích thước file upload.

## 2. Domain, DNS và SSL

1. Primary domain của tài khoản là domain gốc (`hugolabs.site`). Tạo subdomain trong **Domains → Create A New Domain** (`gather.hugolabs.site`); bỏ chọn "Share document root".
2. Giữ DNS ở nơi đang quản lý (ở đây là Cloudflare). **Không đổi nameserver sang host** nếu domain còn dùng cho dịch vụ khác. Chỉ thêm bản ghi `A`: tên `gather`, giá trị là *Shared IP Address* trong trang chủ cPanel, chế độ **DNS only** (không proxy) cho tới khi có chứng chỉ.
3. Cấp chứng chỉ: nếu trang **SSL/TLS Status** không có nút *Run AutoSSL*, chạy trong cPanel Terminal:

   ```bash
   uapi SSL start_autossl_check
   ```

   Sau vài phút `openssl s_client -connect gather.hugolabs.site:443 -servername gather.hugolabs.site` phải cho issuer là Let's Encrypt. AutoSSL chỉ thành công khi DNS đã trỏ đúng.
4. Đặt `APP_ORIGIN=https://gather.hugolabs.site` (không có dấu `/` cuối).

## 3. Đưa mã nguồn lên host

Trên máy dev:

```bash
npm ci
npm run build
zip -r gather-app.zip dist package.json package-lock.json
```

Trong cPanel **File Manager**: tạo thư mục `gather` ở ngoài `public_html` (ví dụ `/home/<user>/gather`), upload `gather-app.zip` vào đó rồi **Extract**. Upload tối đa **một file mỗi lần** (nhiều file chỉ nhận file đầu); tick *Overwrite existing files* khi ghi đè.

## 4. Tạo ứng dụng Node.js

**Tools → Setup Node.js App → Create Application**:

| Trường | Giá trị |
| --- | --- |
| Node.js version | `22.23.4` |
| Application mode | `Production` |
| Application root | `gather` |
| Application URL | `gather.hugolabs.site` |
| Application startup file | `app.mjs` (xem 6.1; **không** dùng `dist/server/main.js`) |

Nhấn **Create**, sau đó **Run NPM Install** (chỉ một lần, đọc cảnh báo ở mục 6.2). Sau mỗi lần sửa cấu hình phải bấm **Save** và chờ thông báo "Application saved" — nếu màn hình tải lại mà giá trị cũ còn đó thì lần lưu đã không thành công.

## 5. Biến môi trường

Thêm bằng **Add Variable** rồi **Done**, cuối cùng **Save** và **Restart**. Không upload file `.env`, không commit giá trị thật.

| Biến | Ghi chú |
| --- | --- |
| `APP_ORIGIN` | `https://gather.hugolabs.site` |
| `DATABASE_PATH` | `./data/uploader.sqlite` (tương đối so với Application root; đừng đặt trong `public_html`) |
| `DRIVE_FOLDER_ID` | Folder cha do OAuth owner sở hữu và cấp quyền cho app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | Theo [Google setup](google-setup.md) |
| `ADMIN_PASSWORD` | ≥ 14 ký tự; nên chỉ dùng chữ, số, `-`, `_` |
| `UPLOAD_URL_ENCRYPTION_KEY`, `SESSION_PEPPER` | `openssl rand -hex 32` (mỗi biến một giá trị riêng) |
| `UPLOADER_INSTANCE_ID` | Giữ ổn định, ví dụ `team-uploader` |
| `ENABLE_CLOUDFLARE_TUNNEL` | `false` |
| `PORT` | **Không đặt**; LiteSpeed tự cấp |

cPanel tự ghi các biến này thành dòng `SetEnv` trong `.htaccess` của document root domain (`/home/<user>/gather.hugolabs.site/.htaccess`) giữa hai dòng `DO NOT REMOVE OR MODIFY`. Đó là chỗ **lưu secret dạng plaintext** trong thư mục home: không sửa tay, không chia sẻ file này, không chụp màn hình có lộ giá trị. Đổi mật khẩu admin: sửa `ADMIN_PASSWORD`, **Save**, **Restart**.

## 6. Ba chỗ khác biệt của host cPanel/LiteSpeed

### 6.1 Startup file `app.mjs`

`dist/server/main.js` chỉ gọi `main()` khi nó là entry của process. LiteSpeed nạp app qua loader riêng nên `main()` không chạy: app không lắng nghe, không ghi log, mọi request trả **503**. Copy [`deploy/cpanel/app.mjs`](../deploy/cpanel/app.mjs) vào Application root (cạnh `package.json`) và đặt làm startup file.

### 6.2 `better-sqlite3` cho glibc 2.28

Binary dựng sẵn `prebuilds/linux-x64.node` yêu cầu `GLIBC_2.29` còn host chỉ có 2.28, và gcc 8.5 của host không biên dịch được C++20 mà Node 22 cần, nên app báo `version 'GLIBC_2.29' not found`. Build module trong container Rocky Linux 8 (cùng glibc) ngay trên máy dev:

```bash
mkdir -p deploy/cpanel/native-out
docker run --rm --platform linux/amd64 -e NODE_VERSION=22.23.4 \
  -v "$PWD:/src:ro" -v "$PWD/deploy/cpanel/native-out:/out" \
  -v "$PWD/deploy/cpanel/build-native.sh:/build.sh:ro" rockylinux:8 bash /build.sh
```

Script in ra glibc cao nhất cần dùng (phải ≤ 2.28) và dòng `LOAD OK`. Trên Apple Silicon container chạy giả lập amd64 nên mất vài phút. Đổi tên `deploy/cpanel/native-out/better_sqlite3.node` thành `linux-x64.node` rồi upload (tick *Overwrite*) vào `/home/<user>/nodevenv/gather/22/lib/node_modules/better-sqlite3/prebuilds/`. Phiên bản Node trong `NODE_VERSION` phải khớp phiên bản chọn trong cPanel.

> **Cảnh báo:** *Run NPM Install* trong cPanel (hoặc đổi phiên bản `better-sqlite3`) khôi phục binary lỗi và app lại trả 503. Sau những lần đó phải upload lại file `.node` rồi Stop → Start app.

### 6.3 Các file `server/schema*.sql`

Code đọc `server/schema.sql`, `schema-v2.sql`, `schema-v3.sql` lúc khởi động (như `Dockerfile` đã copy). Bundle `dist` không chứa chúng, nên tạo `gather/server/` và upload đủ 3 file (từng file một); thiếu file thì app dừng với `ENOENT ... schema-v2.sql`.

## 7. Khởi động và kiểm tra

1. **Stop** rồi **Start App** (Restart đôi khi không đủ khi app đã bị coi là lỗi).
2. Kiểm tra từ máy bất kỳ:

   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" https://gather.hugolabs.site/        # 200
   curl -sS -o /dev/null -w "%{http_code}\n" https://gather.hugolabs.site/api/auth/session  # 401 khi chưa đăng nhập
   ```

3. Mở `/admin`, đăng nhập, tạo link, upload một file nhỏ bằng `/s/<slug>`.
4. Khi cần debug mà chưa có log, trong cPanel Terminal chạy app một lần với đúng env của host (không in secret ra màn hình):

   ```bash
   source ~/nodevenv/gather/22/bin/activate && cd ~/gather
   (set -a; eval "$(grep '^SetEnv ' ~/gather.hugolabs.site/.htaccess | sed -E 's/^SetEnv ([A-Z_]+) (.*)$/export \1="\2"/')"; set +a; PORT=3999 timeout 25 node app.mjs & sleep 9; curl -s -i http://127.0.0.1:3999/ | head -3; wait)
   ```

   `Server listening on port 3999` nghĩa là code và module native ổn; lỗi hiển thị thẳng ở đây (`stderr.log` trong Application root chỉ ghi khi LiteSpeed khởi động app).

## 8. Cập nhật phiên bản

1. `npm run build` ở máy dev. Tên file JS/CSS trong `dist/web/assets` có hash **thay đổi sau mỗi lần build**.
2. Upload **toàn bộ `dist/web`** (cả `assets/`), không chỉ `index.html` — nếu `index.html` trỏ tới file chưa có, trang trắng vì asset trả 404. Cách gọn: nén `dist` rồi upload lên `gather/`, Extract ghi đè.
3. Nếu `server/*.sql` hoặc code server (`dist/server`) đổi, upload cả chúng; thêm migration thì kiểm tra `schema-v*.sql` mới đã lên `gather/server/`.
4. **Không** bấm *Run NPM Install* trừ khi `package.json` đổi dependency (khi đó lặp lại 6.2).
5. **Save** → **Restart**, rồi chạy lại mục 7. Backup SQLite theo [operations §7](operations.md) trước khi migration.

## 9. Xử lý sự cố

| Triệu chứng | Nguyên nhân thường gặp | Cách xử lý |
| --- | --- | --- |
| 503, không có log mới | Startup file là `dist/server/main.js`, hoặc lần Save không được ghi nhận | Đặt `app.mjs`, Save, kiểm tra thông báo "Application saved", Stop → Start |
| 503 sau khi chạy NPM Install | Binary `better-sqlite3` bị khôi phục về bản cần glibc 2.29 | Thực hiện lại 6.2 |
| `GLIBC_2.29 not found` | Dùng binary dựng sẵn | 6.2 |
| `ENOENT ... server/schema-v2.sql` | Thiếu file schema | 6.3 |
| `Cannot find package 'dotenv'` | Chạy trước khi NPM Install xong | Chờ xong rồi Stop → Start |
| "Can't acquire lock for app" | Lệnh install đang chạy hoặc hết hạn giữa chừng | Kiểm tra `nodevenv/<app>/22/lib/node_modules` đã đủ chưa rồi Restart |
| Trang trắng, `/assets/index-….js` 404 | Chỉ upload `index.html`, bỏ sót asset hash mới | Upload toàn bộ `dist/web` (mục 8) |
| Tab vẫn hiện icon cũ | Chrome cache favicon | Hard reload; icon đã có `?v=2` trong `index.html` |
| AutoSSL báo "does not resolve to any IP" | DNS chưa trỏ hoặc chạy trước khi DNS lan | Kiểm tra `dig +short gather.hugolabs.site`, chạy lại `uapi SSL start_autossl_check` |
| `Run AutoSSL` không hiện | Host tắt nút cho tài khoản | Dùng lệnh `uapi` ở mục 2 hoặc ticket cho nhà cung cấp |

## 10. Bảo mật và giới hạn

- Secret nằm trong cPanel UI và `.htaccess` (plaintext, quyền tài khoản). Không đưa ảnh chụp màn hình có giá trị vào chat/ticket; nếu đã lộ, đổi `ADMIN_PASSWORD` và thu hồi/cấp lại refresh token Google.
- Ứng dụng giữ `trust proxy = false` nên limiter theo IP socket gộp mọi người dùng sau proxy của host vào cùng một bucket (cùng giới hạn như khi chạy qua tunnel, xem [operations §5](operations.md)). Theo dõi mã 429; không bật `trust proxy` toàn cục.
- Session đăng nhập và limiter nằm trong bộ nhớ: khi LiteSpeed dừng/khởi động lại process (Restart, ngủ do idle, nâng cấp host) người dùng phải đăng nhập lại.
- Dùng đúng **một** instance. Không bật nhiều worker cho cùng DB.
- Refresh token OAuth ở trạng thái External/Testing có thể hết hạn sau 7 ngày (xem [Google setup](google-setup.md)); khi đó upload báo lỗi Drive cho đến khi cấp lại token.

---

# English

## 1. Choosing a plan

- Needs: cPanel Node.js Selector with Node `22.22.2+` or `24.15.0+` (per `package.json`), cPanel Terminal, a dedicated subdomain, and Docker on the dev machine to build the native module (section 6.2).
- Disk: production `node_modules` is about 342 MB (measured with `npm ci --omit=dev`), but cPanel's NPM Install also installs dev dependencies (about 530 MB). A **500 MB plan is not enough**; **1 GB** works but is tight; **2 GB** is recommended. CPU/RAM are identical across the 500 MB–2 GB plans (2 cores / 2 GB).
- Sender files upload **directly from the browser to Google Drive**, not through the host, so hosting bandwidth/disk does not depend on upload size.

## 2. Domain, DNS and SSL

1. The account's primary domain is the apex (`hugolabs.site`). Create the subdomain under **Domains → Create A New Domain** (`gather.hugolabs.site`), unticking "Share document root".
2. Keep DNS where it is (Cloudflare here). **Do not move nameservers to the host** if the domain serves other services. Add only an `A` record: name `gather`, value the *Shared IP Address* shown on the cPanel home page, **DNS only** (no proxy) until a certificate exists.
3. Issue the certificate. If **SSL/TLS Status** has no *Run AutoSSL* button, run in cPanel Terminal:

   ```bash
   uapi SSL start_autossl_check
   ```

   After a few minutes `openssl s_client -connect gather.hugolabs.site:443 -servername gather.hugolabs.site` must show a Let's Encrypt issuer. AutoSSL only succeeds once DNS resolves.
4. Set `APP_ORIGIN=https://gather.hugolabs.site` (no trailing slash).

## 3. Putting the code on the host

On the dev machine:

```bash
npm ci
npm run build
zip -r gather-app.zip dist package.json package-lock.json
```

In cPanel **File Manager**, create `gather` outside `public_html` (for example `/home/<user>/gather`), upload `gather-app.zip` there and **Extract** it. Upload **one file at a time** (multiple selected files only upload the first); tick *Overwrite existing files* when replacing.

## 4. Creating the Node.js application

**Tools → Setup Node.js App → Create Application**:

| Field | Value |
| --- | --- |
| Node.js version | `22.23.4` |
| Application mode | `Production` |
| Application root | `gather` |
| Application URL | `gather.hugolabs.site` |
| Application startup file | `app.mjs` (see 6.1; **not** `dist/server/main.js`) |

Click **Create**, then **Run NPM Install** once (read the warning in 6.2). After every configuration change click **Save** and wait for "Application saved"; if the page reloads with the old value, the save did not go through.

## 5. Environment variables

Add each with **Add Variable** → **Done**, then **Save** and **Restart**. Do not upload a `.env` file and never commit real values.

| Variable | Notes |
| --- | --- |
| `APP_ORIGIN` | `https://gather.hugolabs.site` |
| `DATABASE_PATH` | `./data/uploader.sqlite` (relative to the Application root; keep it out of `public_html`) |
| `DRIVE_FOLDER_ID` | Parent folder owned by the OAuth owner and authorized for the app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | See [Google setup](google-setup.md) |
| `ADMIN_PASSWORD` | ≥ 14 characters; prefer letters, digits, `-`, `_` |
| `UPLOAD_URL_ENCRYPTION_KEY`, `SESSION_PEPPER` | `openssl rand -hex 32`, an independent value for each |
| `UPLOADER_INSTANCE_ID` | Keep stable, for example `team-uploader` |
| `ENABLE_CLOUDFLARE_TUNNEL` | `false` |
| `PORT` | **Do not set**; LiteSpeed supplies it |

cPanel writes these as `SetEnv` lines into the domain document root's `.htaccess` (`/home/<user>/gather.hugolabs.site/.htaccess`) between the `DO NOT REMOVE OR MODIFY` markers. That is where the **secrets sit in plaintext** inside the home directory: do not hand-edit it, share it, or screenshot values. To change the admin password edit `ADMIN_PASSWORD`, **Save**, **Restart**.

## 6. The three cPanel/LiteSpeed differences

### 6.1 The `app.mjs` startup file

`dist/server/main.js` only calls `main()` when it is the process entry. LiteSpeed loads the app through its own loader, so `main()` never runs: nothing listens, nothing is logged, and every request is a **503**. Copy [`deploy/cpanel/app.mjs`](../deploy/cpanel/app.mjs) into the Application root (next to `package.json`) and use it as the startup file.

### 6.2 `better-sqlite3` for glibc 2.28

The prebuilt `prebuilds/linux-x64.node` requires `GLIBC_2.29`, the host has 2.28, and the host's gcc 8.5 cannot compile the C++20 that Node 22 headers need, so the app fails with `version 'GLIBC_2.29' not found`. Build the module in a Rocky Linux 8 container (same glibc) on the dev machine:

```bash
mkdir -p deploy/cpanel/native-out
docker run --rm --platform linux/amd64 -e NODE_VERSION=22.23.4 \
  -v "$PWD:/src:ro" -v "$PWD/deploy/cpanel/native-out:/out" \
  -v "$PWD/deploy/cpanel/build-native.sh:/build.sh:ro" rockylinux:8 bash /build.sh
```

The script prints the highest glibc symbol it needs (must be ≤ 2.28) and a `LOAD OK` line. On Apple Silicon the amd64 container is emulated and takes several minutes. Rename `deploy/cpanel/native-out/better_sqlite3.node` to `linux-x64.node` and upload it (tick *Overwrite*) to `/home/<user>/nodevenv/gather/22/lib/node_modules/better-sqlite3/prebuilds/`. `NODE_VERSION` must match the version selected in cPanel.

> **Warning:** cPanel's *Run NPM Install* (or changing the `better-sqlite3` version) restores the broken binary and the app returns 503 again. After either, re-upload the `.node` file and Stop → Start the app.

### 6.3 The `server/schema*.sql` files

The code reads `server/schema.sql`, `schema-v2.sql` and `schema-v3.sql` at startup (the `Dockerfile` copies them for the same reason). The `dist` bundle does not contain them, so create `gather/server/` and upload all three, one at a time; without them the app exits with `ENOENT ... schema-v2.sql`.

## 7. Start and verify

1. **Stop**, then **Start App** (Restart is sometimes not enough once the app has been marked failed).
2. From any machine:

   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" https://gather.hugolabs.site/        # 200
   curl -sS -o /dev/null -w "%{http_code}\n" https://gather.hugolabs.site/api/auth/session  # 401 when signed out
   ```

3. Open `/admin`, sign in, create a link, and upload a small file through `/s/<slug>`.
4. When there is no log to read, run the app once in cPanel Terminal with the host's real environment (secrets are not printed):

   ```bash
   source ~/nodevenv/gather/22/bin/activate && cd ~/gather
   (set -a; eval "$(grep '^SetEnv ' ~/gather.hugolabs.site/.htaccess | sed -E 's/^SetEnv ([A-Z_]+) (.*)$/export \1="\2"/')"; set +a; PORT=3999 timeout 25 node app.mjs & sleep 9; curl -s -i http://127.0.0.1:3999/ | head -3; wait)
   ```

   `Server listening on port 3999` means the code and native module are fine; errors show directly (`stderr.log` in the Application root is only written when LiteSpeed starts the app).

## 8. Updating

1. `npm run build` on the dev machine. The JS/CSS file names in `dist/web/assets` carry a hash that **changes on every build**.
2. Upload **the whole `dist/web`** (including `assets/`), not only `index.html`. If `index.html` points at files that are not there, the page is blank because assets return 404. Easiest: zip `dist`, upload it into `gather/`, Extract over the old files.
3. If `server/*.sql` or server code (`dist/server`) changed, upload those too; for a new migration confirm the new `schema-v*.sql` is in `gather/server/`.
4. **Do not** press *Run NPM Install* unless `package.json` dependencies changed (then repeat 6.2).
5. **Save** → **Restart**, then redo section 7. Back up SQLite per [operations §7](operations.md) before a migration.

## 9. Troubleshooting

| Symptom | Usual cause | Fix |
| --- | --- | --- |
| 503, no new log | Startup file is `dist/server/main.js`, or the Save did not register | Set `app.mjs`, Save, confirm "Application saved", Stop → Start |
| 503 after NPM Install | `better-sqlite3` binary restored to the glibc 2.29 build | Redo 6.2 |
| `GLIBC_2.29 not found` | Using the prebuilt binary | 6.2 |
| `ENOENT ... server/schema-v2.sql` | Schema files missing | 6.3 |
| `Cannot find package 'dotenv'` | App started before NPM Install finished | Wait, then Stop → Start |
| "Can't acquire lock for app" | The install is running or timed out mid-way | Check `nodevenv/<app>/22/lib/node_modules` is populated, then Restart |
| Blank page, `/assets/index-….js` 404 | Only `index.html` uploaded; new hashed assets missing | Upload all of `dist/web` (section 8) |
| Tab still shows the old icon | Chrome favicon cache | Hard reload; the icon URL already carries `?v=2` |
| AutoSSL "does not resolve to any IP" | DNS not pointing yet or not propagated | Check `dig +short gather.hugolabs.site`, rerun `uapi SSL start_autossl_check` |
| No `Run AutoSSL` button | Host disabled it for the account | Use the `uapi` command in section 2 or open a ticket |

## 10. Security and limits

- Secrets live in the cPanel UI and in `.htaccess` (plaintext, account-level access). Do not paste screenshots showing values into chats or tickets; if exposed, change `ADMIN_PASSWORD` and revoke/reissue the Google refresh token.
- The app keeps `trust proxy = false`, so the socket-IP limiter puts every user behind the host's proxy into one bucket (same trade-off as behind a tunnel, see [operations §5](operations.md)). Watch for 429s; do not enable `trust proxy` globally.
- Sessions and the limiter are in memory: when LiteSpeed stops or restarts the process (Restart, idle shutdown, host maintenance) users must sign in again.
- Run exactly **one** instance. Do not enable multiple workers on the same DB.
- An OAuth refresh token in External/Testing state may expire after 7 days (see [Google setup](google-setup.md)); until reissued, uploads fail with a Drive error.
