# Docker Desktop: bật/tắt app và Cloudflare Tunnel cùng nhau

## 1. Chuẩn bị một lần

Cần Docker Desktop đang chạy (Linux containers), port 3000 còn trống và cấu hình Google OAuth hợp lệ theo [Google setup](google-setup.md). Không cần cài Node/npm/cloudflared trên máy host. Image chứa frontend build, API, SQLite driver và cloudflared chính thức; app chạy non-root UID/GID `1000:1000`.

1. Nếu chưa có `.env`, sao chép `.env.example` bằng trình quản lý file. **Không ghi đè `.env` đã cấu hình.** Điền OAuth, `DRIVE_FOLDER_ID`, `ADMIN_PASSWORD`, `UPLOAD_URL_ENCRYPTION_KEY`, `SESSION_PEPPER`; giữ keys/pepper ổn định. Không đưa secret vào `VITE_*`, Dockerfile hay build args.
2. Tạo thư mục `data` bên cạnh `docker-compose.yml` (hoặc dùng thư mục hiện có). Cho phép Docker Desktop truy cập thư mục dự án trong Settings → Resources → File sharing nếu được yêu cầu. `.env` phải đọc được và `data` phải ghi được từ UID/GID `1000:1000`; bảo vệ file `0600`, thư mục `0700`, không dùng `chmod 777`. Trên Linux host, operator cần chuẩn bị ownership phù hợp trước khi chạy; container không tự chown dữ liệu.
3. Chọn chế độ trong `.env`:

   **Chỉ local (không mở tunnel):**

   ```dotenv
   ENABLE_CLOUDFLARE_TUNNEL=false
   APP_ORIGIN=http://localhost:3000
   ```

   Mở đúng `http://localhost:3000/admin`. Nếu muốn dùng `127.0.0.1` thay cho `localhost`, đặt `APP_ORIGIN=http://127.0.0.1:3000` và mở đúng origin đó. Cookie luôn có `Secure`; dùng browser hỗ trợ cookie Secure trên HTTP loopback hoặc bật HTTPS tunnel, không bỏ bảo vệ cookie.

   **Public HTTPS qua Quick Tunnel:**

   ```dotenv
   ENABLE_CLOUDFLARE_TUNNEL=true
   TUNNEL_START_TIMEOUT_SECONDS=60
   ```

   Không cần Cloudflare account/token/domain cho Quick Tunnel. Entrypoint đọc `.env` bằng dotenv (không `source`/`eval`), khởi động connector và chờ URL `https://…trycloudflare.com`. Sau đó nó gán `APP_ORIGIN` trong runtime env **trước khi khởi động app**. Không sửa `.env` trên host. Biến env được cấp trực tiếp cho container ưu tiên hơn `.env`; riêng tunnel bật luôn thay `APP_ORIGIN` bằng URL được cấp. Thời gian chờ có thể đặt 1–300 giây.

4. Tại thư mục dự án, chạy một lần để build và tạo Compose project:

   ```bash
   docker compose config
   docker compose build
   docker compose up -d
   ```

   Đây là lệnh operator thực hiện; không có app/tunnel nào được khởi động chỉ bằng `config` hoặc `build`. `up -d` bắt đầu app và có thể liên hệ Google theo cấu hình; chỉ chạy khi được phép. Không chạy đồng thời `npm start`, `start-tunnel.sh`, hoặc container khác trên cùng DB/port.

## 2. Sử dụng nút Start / Stop

Trong **Docker Desktop → Containers**, chọn Compose project **gdrive-team-uploader**. Project có một service cùng tên:

- **Start (▶)**: khởi động cả app và tunnel nếu đã bật trong `.env`.
- **Stop (■)**: gửi tín hiệu dừng, đóng tunnel và cho app tối đa 30 giây drain HTTP/SQLite; Compose chờ 35 giây. Không dùng Force stop trừ khi đã xử lý sự cố.
- Chọn container → **Logs** để xem banner `PUBLIC URL` (hoặc `LOCAL URL`) và **ADMIN URL** sau khi app trả `/health/live` thành công. Copy link đầy đủ `/admin` để quản trị. Không có mật khẩu/token trong banner. Root URL là trang app, **không** phải link nhận file: tạo `/s/<slug>` trong admin rồi chia sẻ.
- Không cần terminal giữ mở. Máy host/Docker Desktop phải tiếp tục chạy và không sleep.
- Sửa nội dung `.env` rồi Stop/Start để nạp lại. Nếu editor thay file bằng rename, bind mount có thể giữ inode cũ; chạy `docker compose up -d --force-recreate` để gắn lại file khi cấu hình chưa cập nhật. Đổi Compose/Dockerfile/code phải build và recreate; nút Start không tự build.

Quick Tunnel là hostname tạm thời và có thể đổi mỗi lần Start. URL cũ ngừng hoạt động; đăng nhập lại và sao chép link chia sẻ mới từ admin. Không dùng Quick Tunnel như endpoint production ổn định. Named tunnel với domain ổn định vẫn được hỗ trợ: tắt `ENABLE_CLOUDFLARE_TUNNEL`, đặt `APP_ORIGIN` theo domain và dùng connector riêng theo [operations](operations.md#5-cloudflare-tunnel-https--stable-public-ingress).

## 3. Local port và origin khi dùng tunnel

Compose ánh xạ **host 3000 → container 3000**, chỉ bind `127.0.0.1` để không expose plaintext/admin qua LAN. Tunnel cùng container kết nối `http://127.0.0.1:3000`; không mở cổng inbound ra Internet.

Ứng dụng chỉ cho phép **một browser origin**:

- Local mode: dùng đúng origin local đã cấu hình.
- Tunnel mode: dùng URL HTTPS trong Logs cho login, admin và upload. Port local vẫn có `/health/live` và `/health/ready`, nhưng thao tác API từ origin local bị từ chối theo thiết kế. Không thêm wildcard CORS hay bỏ exact-origin guard để dùng hai origin cùng lúc.

## 4. Persistence, bảo mật và healthcheck

- `./data:/app/data` giữ SQLite/WAL/SHM khi Stop/Start, rebuild hoặc recreate. `./.env:/app/.env:ro` chỉ đọc tại runtime; Compose không dùng `env_file` hay nội suy secret. `docker compose config` của file này chỉ hiện đường dẫn và biến không nhạy cảm, không dump OAuth/password. Không chia sẻ `.env`, database, Docker debug dump hay ảnh chụp private data.
- `.dockerignore` loại `.env*`, database, data và credentials khỏi build context. Không copy `.env` vào image. Không dùng `docker compose config --environment` để báo cáo vì nó có thể in environment riêng tư.
- Root filesystem read-only, capabilities bị bỏ, `no-new-privileges`, init process và `/tmp` tmpfs giới hạn 64 MiB. Logs xoay vòng 10 MiB × 3. Connector chỉ nhận PATH/HOME, không nhận OAuth/secrets của app; log thô connector không được chuyển ra tab Logs, chỉ URL đúng định dạng được in.
- Healthcheck `/health/ready` có 90 giây khởi động và không tự gọi Google. `unhealthy` thường là lỗi OAuth/folder/readiness; không đồng nghĩa app/tunnel đã dừng và không kích hoạt restart vì healthcheck. Banner chỉ chứng minh app sống, không chứng minh Google upload hay tunnel end-to-end thành công.
- Khi app hoặc connector thoát, supervisor dừng tiến trình còn lại và thoát lỗi; `restart: unless-stopped` cho Docker khởi động lại. Stop chủ động bằng GUI không bị policy này bật lại. Không tự bật tunnel sau lỗi khi cấu hình local-only.
- Không xóa `data`, keys/pepper hoặc dùng hai writer trên cùng DB. Backup SQLite online/restore offline theo [runbook](operations.md#7-backup--restore-sqlite--disaster-recovery); copy riêng main DB đang dùng WAL không an toàn. Các ví dụ named volume trong runbook là lựa chọn host dài hạn, không thay thế bind mount của Desktop.

## 5. Sự cố và cập nhật/rollback

- **Bind mount missing / permission denied:** tạo `data`, đảm bảo `.env` là file thường, kiểm quyền UID 1000 và File sharing. Compose cố ý không tự tạo thư mục thay cho `.env` bị thiếu. Không sửa bằng cách chạy app root.
- **Cloudflare URL timeout:** kiểm outbound DNS/HTTPS tới Cloudflare và TCP 7844 cho connector (HTTP/2), mạng/proxy/firewall, rồi restart. Có thể tăng timeout đến 300 giây. Không fallback âm thầm về origin cũ. Nếu cần tắt public ingress, sửa `.env` sang local-only và Stop/Start.
- **Origin/login bị từ chối:** mở đúng URL của lần Start mới nhất; khi dùng tunnel, không đăng nhập qua nút port `3000` trong Docker Desktop. Xem thêm yêu cầu Secure cookie ở trên.
- **Port 3000 bận:** dừng app/container cũ sau khi kiểm tra không có upload đang chạy. Không đổi một mình port mapping vì origin và tunnel upstream phải khớp.
- **Build/update:** lưu image/digest cũ và backup đã kiểm chứng, build bản mới, Stop instance cũ rồi recreate một instance. Không rolling/blue-green hai instance chung SQLite. Rollback: stop bản mới trước; chỉ dùng image cũ với DB hiện tại nếu schema tương thích, nếu không restore snapshot sang thư mục mới và đổi bind mount. Giữ data/keys cũ để điều tra; rollback DB không rollback file Google.

## English quick reference

Prepare a private `.env` and a writable `data` directory, then run `docker compose config`, `docker compose build`, and (when approved to start) `docker compose up -d` once. Thereafter use Docker Desktop's project **Start/Stop** buttons and the container **Logs** tab. Set `ENABLE_CLOUDFLARE_TUNNEL=true` for a temporary public HTTPS URL; false plus `APP_ORIGIN=http://localhost:3000` for local-only mode. The mounted `.env` is never rewritten or included in the image; runtime origin overrides happen before the app starts. Use the logged HTTPS URL for authenticated actions in tunnel mode, not the local port. Restart loses in-memory login sessions and may change the Quick Tunnel hostname, but the `./data` bind mount retains SQLite state. No live tunnel or Google upload is validated by offline tests/build alone.
