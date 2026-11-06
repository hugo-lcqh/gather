# Operations Runbook / Hướng dẫn vận hành hệ thống

Các lệnh dưới đây là hướng dẫn cho operator **sau khi duyệt host, domain, ngân sách và cửa sổ bảo trì**, không phải bằng chứng đã deploy. Không dùng credential/data production trong CI hay test. Google consent và browser/live gate cần quyền riêng; xem [Google setup](google-setup.md).

## 1. Quyết định deployment / Deployment decision

**Khuyến nghị: single-instance Node hoặc Docker trên host luôn chạy, có disk persistent và public HTTPS.** Frontend build, `/api` và `/health` cùng origin, cùng backend. Cloudflare Tunnel là đường vào HTTPS, không phải nơi lưu DB hay nơi chạy ứng dụng; host ngủ/tắt hoặc tunnel dừng thì link không hoạt động.

### Vì sao không deploy nguyên trạng lên Vercel serverless?

Backend hiện tại **không phù hợp nguyên trạng với Vercel Functions**:

- Filesystem tạm (kể cả `/tmp`) không phải durable volume cho SQLite/WAL; các invocation/instance không chia sẻ cùng state bền vững.
- Auth sessions và rate limiter là in-memory/process-local; cold start/restart mất session, nhiều instance tạo state không nhất quán. Bảng `auth_sessions` trong schema không có nghĩa login được persist.
- Timer maintenance/reconciliation mỗi 60 giây cần process sống liên tục; vòng đời serverless không bảo đảm scheduler chạy sau response.
- File bytes đi trực tiếp từ browser tới Google không giải quyết các giới hạn DB/session/scheduler trên. Không thêm `vercel.json` hoặc Express adapter chỉ để build xanh.

Vercel chỉ host frontend là **thiết kế tương lai**, không phải cấu hình đã hỗ trợ: cần ADR riêng cho rewrite cùng-origin `/api` và `/health` tới backend persistent, forwarding `Origin`/cookies/`Set-Cookie`, no-store, CSP/security headers cả HTML, SPA fallback `/admin` và `/s/*`, TLS/host trust và preview-domain isolation. Gọi API cross-site trực tiếp xung đột cookie `SameSite=Strict` và exact-origin guard. Full-stack serverless chỉ xem lại sau thiết kế remote DB, shared sessions/limiter và durable scheduler; không cấp production secrets cho preview.

## 2. Cấu hình runtime / Runtime configuration

Dùng `.env` riêng tư (quyền `0600`) hoặc runtime secret store. Không commit `.env`, `.env.google-setup`, DB, backup hoặc tunnel credentials; không dùng `VITE_*`, build args hay image layers để chứa secret. `.env.google-setup` không được runtime tự nạp: nhập các giá trị bằng editor/secret UI, không in vào log/chat. Tạo secret độc lập bằng password manager/CSPRNG; mọi giá trị trong ví dụ là placeholder, không phải credential dùng được.

| Biến | Yêu cầu |
| --- | --- |
| `APP_ORIGIN` | Exact scheme/host/port; không path, query, userinfo, fragment hoặc trailing slash. Public bắt buộc HTTPS. HTTP chỉ cho `localhost`, `127.0.0.1`, `[::1]`. |
| `PORT` | Mặc định `3000`; các ví dụ Docker/tunnel bên dưới giữ port này. |
| `DATABASE_PATH` | File persistent, không `:memory:`. Local nên dùng absolute path; Docker dùng `/app/data/uploader.sqlite` trên persistent named volume hoặc bind mount `./data` của Desktop. |
| `DRIVE_FOLDER_ID` | Tùy chọn, chỉ cho tài khoản legacy `env`: **parent auto-create và root probe**, thuộc chủ OAuth, cùng app cấp quyền `drive.file`, chưa xóa và có `canAddChildren`. Manual chỉ hỗ trợ `env`. Tài khoản DB dùng root **Gather Uploads** do app tạo, không cần biến này. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | Tùy chọn, credentials legacy `env` đầy đủ cùng `DRIVE_FOLDER_ID`; không nhập token rclone hoặc đồng thời cấu hình Service Account. Bỏ hẳn các biến legacy khi không dùng; cung cấp rỗng/một phần vẫn fail startup. |
| `GOOGLE_WEB_CLIENT_ID`, `GOOGLE_WEB_CLIENT_SECRET` | Cặp tùy chọn cho Web OAuth; phải có cả hai, ưu tiên client mã hóa trong DB và khóa chỉnh sửa qua API (`OAUTH_CLIENT_FROM_ENV`). Không dùng lại ID/secret Desktop. Có thể bỏ cả cặp và nhập Web client qua admin API. |
| `ADMIN_PASSWORD` | Ít nhất 14 ký tự, duy nhất cho deployment. |
| `SESSION_PEPPER` | Secret độc lập ít nhất 32 bytes, giữ ổn định qua restart/restore. |
| `UPLOAD_URL_ENCRYPTION_KEY` | Đúng 32 bytes: hex 64 ký tự hoặc canonical base64. Giữ nguyên để giải mã upload capability, refresh token tài khoản DB, Web client secret và PKCE verifier trong DB. Không có CLI rotate/re-encrypt. |
| `UPLOADER_INSTANCE_ID` | Nhận diện deployment ổn định (mặc định `team-uploader`), không tạo mới mỗi restart. |
| `NODE_ENV` | `production` cho bản build/deployment. |

| Nơi browser mở | `APP_ORIGIN` |
| --- | --- |
| Dev Vite | `http://127.0.0.1:5173` |
| Bản build local | `http://127.0.0.1:3000` |
| Named tunnel production | `https://uploader.example.com` (thay domain đã duyệt) |

Đổi env phải restart/recreate process/container. Đổi `DRIVE_FOLDER_ID` chỉ áp dụng cho auto request mới và readiness; share cũ giữ `folder_id`, request pending giữ parent/ID snapshot cũ. Không chuyển đích hay tìm/reuse folder cùng tên. Parent/manual folder đều phải là **My Drive của chủ OAuth**: Editor-only, Shared Drive hoặc Service Account không thay thế gate owner/`drive.file`. Nếu parent nghiệp vụ không đáp ứng, dừng rollout để quyết định riêng, không tăng scope.

Không nới CORS/CSRF/CSP hay bỏ cookie `Secure` để chữa sai origin; nếu browser không hỗ trợ Secure cookie trên HTTP loopback thì dùng HTTPS tunnel để thử login.

**Shared hosting cPanel/LiteSpeed:** đã triển khai thực tế (một instance, SQLite WAL trên disk tài khoản) nhưng cần startup file riêng, module `better-sqlite3` build cho glibc 2.28 và các file `server/schema*.sql`; xem [Deploy lên cPanel](deploy-cpanel.md). / **cPanel/LiteSpeed shared hosting:** deployed in practice (single instance, SQLite WAL on the account disk) but it needs its own startup file, a `better-sqlite3` build for glibc 2.28, and the `server/schema*.sql` files; see [Deploying on cPanel](deploy-cpanel.md).

## 3. Local persistent host / Chạy trực tiếp Node

Cần Node theo `package.json` (`^22.22.2 || ^24.15.0`), disk local hỗ trợ SQLite WAL và đủ dung lượng cho DB/WAL/backup. Không đặt DB trên NFS/SMB hoặc thư mục đồng bộ cloud. Chạy từ root repo để resolve schema/static assets; cấu hình working directory cố định khi dùng service manager.

```bash
npm ci
npm run dev
```

Dev chạy Vite trên `127.0.0.1:5173`, proxy `/api` và `/health` tới API port 3000. **Không expose Vite dev server qua tunnel production.** Dừng dev trước khi chạy bản build dùng cùng DB/port.

```bash
npm run typecheck
npm run lint
npm test -- tests/deployment.test.ts
npm run build
npm start
```

Bản build phục vụ frontend + API tại port 3000. Cho vận hành dài hạn: dedicated unprivileged account, service manager (systemd/launchd) khởi động sau reboot, restart khi process crash với backoff, working directory của release và DB ngoài thư mục release. Không dùng PM2 cluster/multiple workers. Cho SIGTERM ít nhất 35 giây: app có deadline shutdown 30 giây. Node hiện bind `0.0.0.0`; firewall phải chặn truy cập port 3000 từ LAN/Internet, chỉ cho `cloudflared` trên cùng host. Không mở inbound port cho tunnel. Giữ máy không sleep và giám sát disk/backup.

## 4. Docker persistent host / Container

**Docker Desktop:** repo đã có `docker-compose.yml` với service `gdrive-team-uploader`, bind mount `./data:/app/data`, `.env` chỉ đọc và Quick Tunnel tùy chọn trong cùng container. Xem [hướng dẫn GUI Start/Stop và Logs](docker-desktop.md). Các mục 4.1–4.2 dưới đây là **phương án host dài hạn dùng named volume và connector riêng**, không ghi đè Compose Desktop hoặc chạy hai phương án cùng lúc. Tắt `ENABLE_CLOUDFLARE_TUNNEL` khi dùng connector riêng.

### 4.1 Image và volume

Dockerfile multi-stage dùng cùng Node/Debian ABI cho `better-sqlite3`, bỏ compiler/dev dependencies khỏi runtime; code root-owned, app chạy UID/GID `1000:1000`. Không cần secret khi build. `VOLUME` trong Dockerfile **không tự gắn lại dữ liệu đúng lần sau**: phải dùng named volume cố định. Không dùng anonymous volume hoặc writable container layer để lưu DB.

Chọn release tag bất biến (ví dụ `release-001`, không tái sử dụng tag), lưu image digest cho rollback:

```bash
docker build -t gdrive-team-uploader:release-001 .
docker volume create uploader_data
```

**Chọn Docker CLI hoặc Compose, không chạy cả hai.** `.env` có `APP_ORIGIN=https://uploader.example.com`; flags bên dưới cố định DB/port của container để không vô tình lấy path local từ `.env`.

```bash
docker run -d \
  --name gdrive-team-uploader \
  --restart unless-stopped \
  --stop-timeout 35 \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -p 127.0.0.1:3000:3000 \
  --mount type=volume,source=uploader_data,target=/app/data \
  --env-file .env \
  -e NODE_ENV=production -e PORT=3000 -e DATABASE_PATH=/app/data/uploader.sqlite \
  gdrive-team-uploader:release-001
```

Named volume mới thừa hưởng ownership `/app/data` từ image; kiểm tra volume cũ/bind mount có quyền ghi UID/GID `1000:1000`, directory `0700`, DB/backup `0600`. Không sửa bằng `chmod 777`. Docker HEALTHCHECK đã có readiness probe. `unless-stopped` chỉ restart khi process thoát, không restart vì trạng thái unhealthy.

### 4.2 Mẫu Docker Compose cho host dài hạn (thay thế Desktop)

Lưu mẫu thành `docker-compose.host.yml` nếu chọn phương án này; dùng `docker compose -f docker-compose.host.yml` thay cho `docker compose` trong mọi lệnh runbook của phương án host. Volume external được tạo ở trên để tránh tạo nhầm volume theo project/release. Network bridge cần outbound DNS/HTTPS tới Google; **không** đặt `internal: true`. `cloudflared` trong hướng dẫn này chạy trên host, truy cập port chỉ publish loopback.

```yaml
services:
  uploader:
    image: gdrive-team-uploader:release-001
    container_name: gdrive-team-uploader
    restart: unless-stopped
    stop_grace_period: 35s
    user: "1000:1000"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=64m
    ports:
      - "127.0.0.1:3000:3000"
    env_file:
      - .env
    environment:
      NODE_ENV: production
      PORT: "3000"
      DATABASE_PATH: /app/data/uploader.sqlite
    volumes:
      - uploader_data:/app/data
    networks: [uploader]
    healthcheck:
      test: ["CMD", "node", "--input-type=module", "-e", "fetch('http://127.0.0.1:3000/health/ready', {signal: AbortSignal.timeout(3000)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s
volumes:
  uploader_data:
    external: true
    name: uploader_data
networks:
  uploader:
    driver: bridge
```

```bash
docker compose config --quiet
docker compose up -d --no-build
docker compose ps
```

Với mẫu host dùng `env_file` này, không in `docker compose config` đầy đủ hoặc `docker inspect` toàn bộ vào log/chat vì env có secret. Compose Desktop của repo chỉ bind mount `.env`, không nội suy secret vào config. Không xóa volume bằng `docker compose down -v`, `docker volume prune` hoặc `docker volume rm` trong quy trình update/rollback.

## 5. Cloudflare Tunnel HTTPS / Stable public ingress

### 5.1 Named tunnel cho host persistent

Điều kiện: operator đã duyệt domain/Cloudflare zone, có quyền quản lý DNS/tunnel, `cloudflared` được cài riêng trên host. Nó không phải dependency của uploader. Dùng named tunnel với hostname ổn định; Quick Tunnel `trycloudflare.com` chỉ dành cho test có giám sát vì hostname có thể đổi và không có cam kết availability.

1. Cấu hình runtime `APP_ORIGIN=https://uploader.example.com` và restart bản build/container. Không dùng origin HTTP nội bộ làm public origin; không có dấu `/` cuối.
2. Operator tạo tunnel và DNS route (các lệnh này thay đổi hạ tầng, chỉ chạy sau phê duyệt):

   ```bash
   cloudflared tunnel login
   cloudflared tunnel create team-uploader
   cloudflared tunnel route dns team-uploader uploader.example.com
   ```

3. Lưu cấu hình riêng tư ở `/etc/cloudflared/config.yml`, thay UUID/domain/path theo output của operator. File JSON tunnel credential quyền `0600`, chỉ account chạy connector đọc được; không để trong repo/image. `cert.pem` từ login có quyền quản lý tài khoản: giữ riêng, connector runtime chỉ cần credential tunnel.

   ```yaml
   tunnel: REPLACE_WITH_TUNNEL_UUID
   credentials-file: /etc/cloudflared/REPLACE_WITH_TUNNEL_UUID.json
   ingress:
     - hostname: uploader.example.com
       service: http://127.0.0.1:3000
     - service: http_status:404
   ```

4. Kiểm tra cấu hình rồi chạy connector bằng service account có quyền đọc file; dùng service manager của host cho cả app và connector để tự khởi động sau reboot:

   ```bash
   cloudflared tunnel --config /etc/cloudflared/config.yml ingress validate
   cloudflared tunnel --config /etc/cloudflared/config.yml run REPLACE_WITH_TUNNEL_UUID
   ```

5. Public TLS kết thúc ở Cloudflare edge; kết nối edge–connector đi qua tunnel mã hóa, HTTP connector–Node chỉ ở loopback cùng host. DNS/certificate phải active; bật redirect HTTP → HTTPS ở edge, chỉ bật HSTS sau khi HTTPS đã kiểm chứng. Nếu connector nằm trên host khác, không dùng HTTP qua mạng không tin cậy: cần TLS origin có certificate được verify. Không dùng `noTLSVerify`.
6. Forward toàn bộ frontend, `/api`, `/health`, `/admin`, `/s/*` tới **một** upstream. Giữ nguyên `Origin`, cookies/`Set-Cookie`, `Cache-Control: no-store` và security headers. Bypass edge cache cho hostname app, không dùng Cache Everything, URL rewrite làm đổi origin hoặc wildcard CORS. Nếu thêm Cloudflare Access/WAF, phải duyệt policy cho sender/health monitor và kiểm lại flow; không vô tình bắt người gửi đăng nhập Google.
7. Kiểm tra local và public health theo mục 8; mở `https://uploader.example.com/admin`, login và kiểm SPA route. Chỉ phát link HTTPS cùng hostname. Cần browser/live gate được owner duyệt để chứng minh Google PUT/CORS/308/Range và đúng owner/folder; health/unit tests không chứng minh upload thật. File bytes vẫn đi trực tiếp browser → Google, không qua tunnel/backend. Không publish callback của Desktop OAuth helper lên tunnel.

Ứng dụng giữ `trust proxy = false`; không tin tùy ý `X-Forwarded-For`. Limiter theo IP socket có thể gộp người dùng sau tunnel thành một bucket: giám sát 429, không tự bật trust proxy toàn cục. Nếu cần client-IP-aware limiting, phải review trusted-proxy boundary riêng.

### 5.2 Local HTTPS thử nghiệm

Theo [Google setup, bước 6](google-setup.md#6-chạy-local-qua-cloudflare-tunnel), dùng bản build và Quick Tunnel, cập nhật `APP_ORIGIN` theo hostname được cấp rồi restart app. Đổi hostname cần login/chia sẻ link lại. Không dùng Quick Tunnel như deployment production bền vững hoặc để máy sleep.

## 6. Single-instance và cập nhật / Update and rollback

**D1: Gather giả định một tiến trình Node — DUY NHẤT 1 INSTANCE** ghi vào DB: không horizontal scaling, PM2 cluster, rolling update chồng process hoặc hai backend dùng chung SQLite/WAL. Account/client/OAuth state mới bền vững trong SQLite, registry đọc DB mỗi lần resolve; điều đó **không** biến toàn app thành multi-process-safe. Admin/share sessions, HTTP/allocation limiter và telemetry vẫn process-local; session đăng nhập mất sau restart, admin phải đăng nhập lại như trước và sender phải mở khóa lại. Bảng `auth_sessions` không persist phiên web. Telemetry live là best-effort, mất khi restart, không phải audit hay bằng chứng hoàn tất; chỉ metadata Drive đã được backend verify mới xác nhận file. Nhiều volume riêng cũng không giải quyết các giới hạn này. Giữ nguyên `UPLOADER_INSTANCE_ID`, encryption key và pepper qua restart; không hứa queue browser tiếp tục sau reload.

**English:** Gather assumes one Node process. SQLite-backed account/client/OAuth state and fresh registry reads do not provide shared admin/sender sessions, rate limits, allocation limits, or telemetry. Restart signs admins out as before; senders must unlock again. Live telemetry is process-local/best-effort, not durable audit or proof of completion. Do not run Passenger/PM2 workers, overlapping releases, or multiple backends against the same DB.

### 6.1 Migration và rollout / Migration and rollout

Chiến lược hiện tại: **stop-before-start (recreate)** với maintenance window. Không blue/green hoặc canary đồng thời trên production DB; chỉ dùng staging độc lập với DB/credential/folder test đã được duyệt. Mở app trên bản sao DB production có thể chạy reconciliation tới Google: restore drill mặc định offline, không khởi chạy runtime với credential production.

Multi-Google thêm **migration 4** (`server/schema-v4.sql`) sau migration 3 auto-create. Khi mở DB, runtime áp dụng migration còn thiếu từ v1–v3 lên v4: thêm account/client/OAuth state, account provenance cho share/request/upload và backfill `uploads.folder_id` từ share. `account_id = NULL` luôn là legacy `env`, không phải default hay tài khoản bị xóa. Image/bundle deployment phải có đủ **bốn file SQL**: `server/schema.sql`, `server/schema-v2.sql`, `server/schema-v3.sql`, `server/schema-v4.sql` (Dockerfile copy cả bốn; cPanel upload vào `gather/server/`). **Backup DB nhất quán gồm WAL, đã kiểm chứng trước lần start bản mới đầu tiên** theo mục 7. Binary cũ chỉ hỗ trợ đến v3 sẽ từ chối DB v4, kể cả chưa kết nối tài khoản. Rollback không chỉ đổi image, không drop bảng hoặc sửa `schema_migrations` để lách kiểm tra. Nếu schema không tương thích, chọn forward fix hoặc **restore pre-migration backup trước khi start binary cũ**, có phê duyệt theo mục 7; restore mất mọi write sau snapshot, kể cả account/OAuth state/idempotency đã lưu, và không hoàn tác folder/file Drive.

**English:** Opening the DB applies additive migration 4 after v3; ship all four SQL files listed above, including `schema-v4.sql`. Take a validated WAL-consistent backup before the first upgraded start. Old binaries supporting at most v3 reject v4: restore a compatible pre-migration snapshot into a new directory/volume **before starting the old binary**, or forward-fix. Never edit migration versions/drop tables to downgrade. Restore loses later DB writes, not later Drive files or grants.

1. Build/kiểm tra image mới trước, lưu digest image cũ, schema version và tham chiếu phiên bản secret (không ghi giá trị secret). Thông báo bảo trì, chặn traffic mới ở edge, cho request đang chạy hoàn tất; dừng ingress không thu hồi resumable capability đã cấp cho browser.
2. Tạo online backup đã kiểm chứng theo mục 7. Nếu yêu cầu recovery point ngay lúc cutover, quiesce uploads, stop app rồi tạo thêm backup từ DB đã dừng; không cho hai app mở cùng DB.
3. Dừng process cũ với SIGTERM, chờ đóng DB/maintenance. Compose: `docker compose stop -t 35 uploader`. Nếu shutdown timeout, kiểm tra recovery trong maintenance trước khi tiếp tục; không giả định đã drain sạch.
4. Đổi image tag/digest trong Compose, giữ volume/keys, rồi `docker compose up -d --no-build uploader`. Với local Node dùng release cũ/mới nhưng cùng absolute DB path; service manager phải stop trước start.
5. Chỉ mở lại traffic sau `/health/live` và `/health/ready` đạt yêu cầu, login lại được, shares/uploads vẫn còn và hoàn tất live gate được duyệt ở mục 6.3. Health chưa thay browser/live gate.
6. **Rollback:** chặn ingress, stop bản mới trước; chỉ chạy image cũ trên DB hiện tại nếu schema tương thích. Không downgrade schema mù (runtime từ chối schema mới hơn). Nếu không tương thích, restore backup sang **volume mới** bằng mục 7, giữ nguyên volume lỗi để điều tra, trỏ image cũ vào DB/keys đúng phiên bản rồi kiểm tra offline/health trước khi mở traffic.

Rollback DB mất thay đổi sau thời điểm backup và không rollback file đã tồn tại trên Google. Đối chiếu upload IDs/state với Drive trước khi retry để tránh trùng; không tự xóa file hay reset trạng thái. Không rotate encryption key tùy tiện; DB thiếu key cũ không giải mã được capability. Chuyển blue/green/canary chỉ sau ADR shared durable state + scheduler/locking.

### 6.2 Phục hồi yêu cầu tạo link / Pending recovery

**Phạm vi:** UI mặc định auto; manual là lựa chọn **Nhập Folder ID / URL thủ công** cho folder đã qua gate, không phải fallback tự động khi auto lỗi. Mỗi yêu cầu mới khác key có folder riêng dù trùng tên. Rename share không rename folder; deactivate/xóa share không xóa folder/file. API chặn xóa share có lịch sử upload; PATCH share không đổi destination. API chuyển account riêng chỉ đổi destination cho upload mới (mục 6.4). Không cleanup Drive tự động.

UI gửi `Idempotency-Key` UUID-v4 cho cả auto và manual. Auto bắt buộc key; manual legacy không key vẫn được hỗ trợ nhưng **không có bảo đảm idempotency**. Backend lưu snapshot trong `share_creation_requests`, gồm parent/child ID và PIN hash, không PIN thô. Account/root snapshot được chọn trong transaction reserve; retry không theo default mới. Child ID được persist trước Drive POST; chỉ publish share sau khi folder đã được xác minh và transaction hoàn tất. Vì vậy folder có thể tồn tại khi record còn `pending`, nhưng chưa có link usable/listed. Timer maintenance upload **không tự tiếp tục pending share creation**; cần retry đúng request.

1. **Timeout/mất response/503 retryable:** giữ tab, dùng **Thử lại tạo link** khi nút được bật; UI giữ nguyên key, payload và PIN trong memory, không retry vô hạn. Retry dùng saved parent/ID, verify folder đã có rồi hoàn tất, không cấp ID mới hoặc xóa bù. Đổi parent env không sửa một pending request. Nếu parent cũ mất quyền, khôi phục quyền/credentials theo phê duyệt thay vì retarget.
2. **409 đang xử lý:** tuân thủ `retryAfterMs`/`Retry-After` (in-progress conflict gợi ý 2 giây). Lease backend là 60 giây; sau crash có thể phải chờ lease hết. Không chạy request song song hoặc đổi key để vượt lease; route tạo share giới hạn 5 request/phút.
3. **Lỗi không retryable:** quota cần xử lý dung lượng trước; auth cần kiểm consent/token; owner/permission hoặc folder mismatch cần điều tra. Cùng key nhưng payload/PIN khác, folder sai parent/name/owner/app marker, hoặc replay share đã xóa đều fail closed `CONFLICT`; không adopt, move, rename hoặc xóa folder để ép thành công. Replay completed trả share hiện tại, không tạo lại share đã xóa.
4. **Reload/đóng tab hoặc muốn sửa thông tin:** UI mất pending key/PIN sau reload, không có browser storage hay resume xuyên reload. Trước **Bắt đầu yêu cầu mới**, dùng **Làm mới danh sách** và kiểm Drive dưới quyền operator; request cũ có thể đã thành công. Không coi folder cùng tên là bằng chứng cùng request. Nếu không biết key/payload cũ, không dựng lại từ phỏng đoán và không blind create; dừng để operator/maintainer đối chiếu snapshot DB/Drive riêng tư.
5. **Điều tra pending:** tạo backup WAL-safe trước. Chỉ kiểm tra read-only có mục tiêu trên DB bằng công cụ operator được duyệt: state/lease, saved request/share ID, parent/folder ID và app markers trên Drive. Không `SELECT *`, dump DB/PIN hash/request body/token hoặc đưa ID thật vào ticket/log/chat. V1 không có CLI/UI resume sau reload hay nút abandon; không sửa/xóa record, reset lease/ID, mark completed thủ công hoặc tạo link vào một pending folder. Nếu không còn request gốc để replay, giữ record/folder và chuyển maintainer lập phương án có phê duyệt.

Giữ `UPLOADER_INSTANCE_ID` ổn định: auto recovery xác minh marker instance hiện tại cùng request/parent/name/owner. V1 không có TTL/cleanup cho pending **hoặc completed** records; completed records là tombstone chống replay tạo lại, kể cả sau xóa share. Theo dõi tăng trưởng DB/WAL và tuổi/số lượng pending bằng kiểm tra riêng tư; không prune bảng như cách giảm dung lượng. Snapshot restore có thể làm mất tombstone/ID mới hơn backup: đối chiếu Drive trước tạo lại để tránh folder/link trùng.

### 6.3 Live approval gate / Phê duyệt thao tác Google thật

Không tự chạy live test trong CI hoặc coi mocks là xác nhận Google. Owner phải phê duyệt rõ project/Web client/Production, các tài khoản, việc tạo root/folder/file, parent, tên thử và origin; switch/disable/reconnect/revoke/cleanup là các quyền riêng. Dùng cùng OAuth owner/app `drive.file`, không tăng scope hoặc tạo public permission:

- Tạo một auto link tên Unicode đã duyệt; kiểm child trực tiếp đúng parent/owner và không có `anyone` grant mới. Replay cùng key bằng client kiểm thử đã duyệt để kiểm fixed/preallocated-ID support và cùng share/folder; không dump auth headers/PIN/capability. Nếu Google từ chối fixed-ID folder create, **dừng rollout để sửa thiết kế**, không fallback blind POST.
- Kiểm manual folder đã được app cấp quyền; upload ảnh nhỏ và video được duyệt từ `APP_ORIGIN` thật, kiểm Google PUT/CORS/308/Range, pause/resume/retry và backend xác minh đúng child. Bytes vẫn đi browser → Google.
- Multi-account: connect ít nhất hai account đã duyệt, kiểm root **Gather Uploads** đúng owner/không parent/không public grant; reconnect sau provisioning lỗi dùng lại root. Kiểm default/new link/manual `env`, chuyển link A → B trong lúc có upload A: upload đang chạy vẫn vào A, upload mới vào B, file cũ nguyên trạng. Chỉ thử disable/reauth/delete/revoke khi owner duyệt tác động grant cùng project; kiểm `ACCOUNT_IN_USE` và `{ revoked }`, không coi delete local là Google revoke thành công.
- Không lưu HAR/trace/log có secret/capability, không tự xóa folder/file. Báo riêng kết quả live; khi chưa được duyệt/chưa chạy phải ghi **“live gate not run”** và không rollout tự động. Bootstrap/readiness chỉ kiểm metadata/quyền, không chứng minh workflow fixed-ID hay browser upload.

**English live gate:** Obtain explicit owner approval for the same-project Web client/Production status, accounts, origin, and all root/folder/file creation. Test preallocated-ID root and Unicode child creation/replay, ownership/parent/no public grants, manual `env`, browser PUT/CORS/308/Range and pause/resume/retry. Approve two-account connect/reconnect and A → B switching with an in-flight A upload separately; verify old uploads/files stay in A and new uploads use B. Disable, reauth, deletion/revocation, and cleanup need explicit approval because grants may affect same-project clients. Mocks, bootstrap and health are not live evidence. Without approval/results report **“live gate not run”**, never auto-roll out.

### 6.4 Tài khoản, khóa và phục hồi / Accounts, keys, and recovery

| Trường hợp | Hành động operator / Operator action |
| --- | --- |
| Web client/first run | Tạo **Web application client trong cùng project** với Desktop cũ, Publish External consent sang **Production** trước rollout; đăng ký exact `<APP_ORIGIN>/api/admin/google/callback`. Legacy env và cặp Web env đều tùy chọn. UI legacy không có nghĩa đã có account panel: dùng API chuẩn trong [Google setup §2.1](google-setup.md#21-thiết-lập-web-oauth-qua-adminapi). / Create a same-project Web client, publish External consent to Production, and register the exact callback before rollout. Both legacy env and Web env are optional; use the documented API if the frontend lacks the panel. |
| `provisioning` sau lỗi/crash root | Root ID và marker đã lưu trước POST. Sau phê duyệt, connect lại **cùng Google account/permission_id**, giữ instance ID: exact-ID GET → POST → 409 GET/verify dùng lại root. Không có lease root hay maintenance recovery; không sửa ID/marker, xóa row hoặc tạo root khác bằng tay. / Reconnect the same Google identity to retry its saved root ID; no root lease or maintenance recovery exists. Do not edit IDs/markers or delete rows. |
| Chuyển account cho link | `POST /api/admin/shares/:id/account` với `{ accountId, expectedAccountId }` (`env` hoặc UUID). Đích phải usable/active; stale expected/CAS thua trả `409 SHARE_ACCOUNT_CHANGED`, refresh share trước quyết định tiếp. Đích bằng hiện tại là no-op; không có requestId/ledger/replay guarantee. Crash/race có thể để lại folder rỗng mồ côi, không tự cleanup. File cũ không move/delete; upload đã admit giữ account + folder snapshot cũ, upload mới theo đích mới. / Refresh before retrying a conflict; no transfer ledger exists. Empty orphan folders are accepted after a crash/race. Old files and admitted uploads retain their destinations; only new uploads switch. |
| Disable / `needs_reauth` | Disable chặn create nhưng cho verify/check upload cũ; reconnect không tự enable tài khoản disabled. `needs_reauth` chặn sử dụng; reconnect đúng account sau kiểm consent/client. Không fallback sang default/env, không đổi default để chữa link hỏng. / Disabled accounts still allow old-upload verification; reconnect does not enable them. Reauthorize `needs_reauth` accounts; there is no fallback. |
| DELETE / revoke | `409 ACCOUNT_IN_USE` nếu còn **bất kỳ share**, kể cả inactive, hoặc upload nonterminal dùng account. Khi hết blockers: transaction xóa mềm (`deleted`), bỏ default và purge token; giữ historical account ID (không SET NULL). Sau commit mới revoke best-effort, trả `{ revoked }`; `false` không có nghĩa local delete thất bại. Deleted không nằm trong list/default/limit 10; reconnect cùng permission ID hồi sinh row/root cũ. / Deactivate is not enough to delete an account. Local soft-delete/purge commits before best-effort revoke; history is retained and reconnect revives the row/root. |
| Revoke Google grant | Cần owner duyệt riêng: revoke có thể vô hiệu hóa quyền của app cho cùng owner/project, kể cả client/token Desktop `env` cùng project; không hứa cô lập từng token hoặc thu hồi ngay capability đã cấp. Kiểm và reauthorize các account/env bị ảnh hưởng, không tự cấp lại trong CI. / Revocation may affect the owner's app grant across same-project clients, including Desktop/env tokens; do not promise token isolation or immediate upload-capability revocation. Review and reauthorize affected credentials under owner approval. |
| Mất/sai encryption key | Không đổi key để chữa readiness. Runtime chỉ nạp key version 1; thay key không re-encrypt ciphertext. Mất key làm mất khả năng giải mã URL upload, token DB, Web secret, verifier OAuth pending. Ưu tiên restore key cũ từ secret store cùng snapshot phù hợp; nếu không thể, nhập lại Web client (hoặc cặp env), reconnect từng account và bắt đầu OAuth mới. Không phục hồi được capability cũ bằng token mới; không tự reset upload/DB hay hứa resume. / Restore the original key first. Without it, re-enter the Web client and reconnect accounts; pending OAuth must restart. New tokens cannot recover old encrypted capabilities. No automatic rotation/re-encryption CLI exists. |

Backup trước mọi sửa chữa; không dump DB/token, query callback, PIN/hash, cookie, OAuth URL hoặc resumable URL vào log/ticket. Đổi Client ID làm các account dùng ID cũ cần reauth; cặp `GOOGLE_WEB_CLIENT_*` env ưu tiên DB và chỉ đổi sau restart. Xóa local không xóa Drive root/file và không bảo đảm revoke thành công; cleanup/revoke/consent/upload thật luôn cần approval riêng. / Back up before repair; never log secret-bearing data. Env Web credentials override DB and change only after restart. Local deletion never deletes Drive data or guarantees revocation; live cleanup/revoke/consent/upload need explicit approval.

## 7. Backup & restore SQLite / Disaster recovery

### 7.1 Online backup (WAL-safe)

**Không copy riêng main SQLite khi WAL đang hoạt động**: giao dịch committed có thể chỉ nằm trong `uploader.sqlite-wal`. Copy main/WAL/SHM lần lượt cũng không tạo snapshot atomic. Checkpoint rồi copy khi writer còn chạy vẫn có race. Không dùng `docker cp` trên live main DB. Dùng SQLite online backup API `better-sqlite3.backup()`, chờ hoàn tất, kiểm `PRAGMA integrity_check` và `foreign_key_check`, đóng connection rồi mới export artifact. API tạo snapshot nhất quán, có thể gồm write diễn ra trong quá trình backup; không hứa đúng thời điểm bắt đầu hoặc zero contention. Đảm bảo đủ disk, giám sát lỗi/busy và retry có backoff; không chấp nhận file partial.

**Local:** chạy từ root repo bằng account có quyền đọc DB/WAL và ghi backup directory. Thay hai path bằng `DATABASE_PATH` thực tế và backup root riêng tư. Script không load `.env`, không khởi chạy server và không liên hệ Google. Source mở readonly/fileMustExist để typo không tạo DB rỗng. Mỗi lần dùng directory mới, chỉ công bố `snapshot.sqlite` sau khi validation thành công:

```bash
node --input-type=module - ./data/uploader.sqlite ./data/backups <<'BACKUP_JS'
import Database from 'better-sqlite3';
import { chmodSync, mkdirSync, mkdtempSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';

process.umask(0o077);
let source;
let snapshot;
try {
  const [sourceArg, backupRootArg] = process.argv.slice(2);
  if (!sourceArg || !backupRootArg) throw new Error('Paths required');
  source = new Database(resolve(sourceArg), { readonly: true, fileMustExist: true });
  const backupRoot = resolve(backupRootArg);
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const directory = mkdtempSync(join(backupRoot, 'snapshot-'));
  const partial = join(directory, 'snapshot.partial.sqlite');
  const complete = join(directory, 'snapshot.sqlite');
  await source.backup(partial);
  snapshot = new Database(partial, { readonly: true, fileMustExist: true });
  const integrity = snapshot.pragma('integrity_check');
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' ||
      snapshot.pragma('foreign_key_check').length !== 0) throw new Error('Invalid snapshot');
  snapshot.close();
  snapshot = undefined;
  source.close();
  source = undefined;
  chmodSync(partial, 0o600);
  renameSync(partial, complete);
  process.stdout.write(`${complete}\n`);
} catch {
  process.stderr.write('Backup failed; do not use partial snapshot\n');
  process.exitCode = 1;
} finally {
  snapshot?.close();
  source?.close();
}
BACKUP_JS
```

**Docker:** giữ nguyên toàn bộ body/terminator `BACKUP_JS` trên, chỉ thay dòng mở đầu bằng:

```bash
docker exec -i --user 1000:1000 gdrive-team-uploader node --input-type=module - /app/data/uploader.sqlite /app/data/backups <<'BACKUP_JS'
```

Không chạy một heredoc trống; copy body từ ví dụ local. Chỉ sau exit code 0, output là đường dẫn artifact đã đóng/validated. Thay `REPLACE_ME` bằng suffix directory mà script vừa in, rồi copy **completed snapshot**, không copy main DB:

```bash
umask 077
mkdir -p ./backups
docker cp gdrive-team-uploader:/app/data/backups/snapshot-REPLACE_ME/snapshot.sqlite ./backups/snapshot.sqlite
```

Dùng destination mới cho mỗi export, không ghi đè bản tốt trước đó. Backup trong cùng volume/host không bảo vệ khi mất disk: chuyển artifact đã kiểm chứng vào backup store off-host được mã hóa và kiểm soát truy cập, ghi checksum, thời điểm hoàn tất, image digest/schema version và secret-version reference riêng. Không ghi token/capability, nội dung DB hoặc secret vào báo cáo/log. Backup chứa dữ liệu riêng tư/passcode hashes, encrypted capability, **refresh token tài khoản DB, Web client secret và PKCE verifier đã mã hóa**, nên bảo vệ như secret. Legacy env credentials không nằm trong DB. Giữ encryption key/pepper và runtime credentials trong secret store độc lập, có phương án recovery; DB backup một mình không giải mã được secrets. Operator quyết định lịch/retention/RPO/RTO theo nhu cầu, chạy restore drill định kỳ và trước update; không tự prune backup khi chưa có chính sách duyệt.

**English backup:** Never copy only a live SQLite main file, or copy main/WAL/SHM sequentially while writers run. Use the online backup command above, wait for completion and integrity/foreign-key validation, then export only `snapshot.sqlite`. For a cold filesystem copy, stop every writer/backup job and prevent automatic restart first; preserve the main file **and any matching `-wal`/`-shm` files that remain** as one frozen set. Keep encrypted off-host copies and the matching key/pepper/runtime secrets separately. Backups now include encrypted DB refresh tokens, Web client secrets and OAuth verifiers; legacy env credentials remain outside SQLite.

Bộ cold-copy main/WAL/SHM **không phải** single-file snapshot dùng trong mục restore dưới đây. Giữ nguyên bộ gốc; mở một bản sao cô lập của cả bộ bằng SQLite offline (không runtime/Google), dùng lệnh backup ở trên để tạo/validate `snapshot.sqlite` trước khi restore. Không bỏ WAL đã chụp rồi coi main là backup hoàn chỉnh. / A cold main/WAL/SHM set is not the single-file snapshot used below. Preserve the original set; open an isolated complete copy with SQLite offline, not the app, and use the backup command above to create a validated `snapshot.sqlite` first. Never discard the captured WAL and treat its main file as complete.

### 7.2 Restore vào directory/volume mới, không trộn WAL cũ

1. Xác minh checksum, provenance, version của snapshot và key/pepper tương ứng. Thử offline trên staging riêng trước; không start app hoặc dùng OAuth production trong drill. Xem snapshot đã chọn là recovery point; mất write sau đó và không tự hoàn tác Drive files.
2. Khi thực sự cutover: chặn ingress, dừng **mọi writer** và backup job, stop app/service manager để nó không tự restart. Docker: `docker stop -t 35 gdrive-team-uploader`. Giữ volume/DB lỗi nguyên trạng để rollback/điều tra; không xóa các file WAL/SHM của DB đang chạy.
3. Dùng directory hoặc **volume mới, rỗng**, không ghi đè live main DB, không mang theo `uploader.sqlite-wal`/`uploader.sqlite-shm` cũ. Chỉ copy completed snapshot sau khi job backup thành công.
4. **Local:** tạo directory mới quyền `0700` bằng account chạy app, copy snapshot thành `uploader.sqlite` với quyền `0600`. Đổi `DATABASE_PATH` sang absolute path mới sau bước validation dưới đây. Không trỏ nhầm app vào directory rỗng (runtime sẽ tạo DB mới).
5. **Docker:** tạo named volume mới (ví dụ `uploader_restore_001`). Với image/tag đúng phiên bản, tạo helper container **không start server**, rồi copy snapshot vào volume mới:

   ```bash
   docker volume create uploader_restore_001
   docker create --name uploader-restore --network none --mount type=volume,source=uploader_restore_001,target=/app/data gdrive-team-uploader:release-001
   docker cp ./backups/snapshot.sqlite uploader-restore:/app/data/uploader.sqlite
   docker run --rm --network none --user 0:0 --mount type=volume,source=uploader_restore_001,target=/app/data --entrypoint node gdrive-team-uploader:release-001 --input-type=module -e 'import { chownSync, chmodSync } from "node:fs"; chownSync("/app/data", 1000, 1000); chmodSync("/app/data", 0o700); chownSync("/app/data/uploader.sqlite", 1000, 1000); chmodSync("/app/data/uploader.sqlite", 0o600);'
   ```

   Xác nhận volume tên này chưa có dữ liệu trước khi copy; tên chỉ là placeholder, mỗi lần restore chọn volume mới. Helper `uploader-restore` chỉ giữ mount để copy, tuyệt đối không `docker start` nó. Root chỉ dùng sửa ownership trong helper offline; runtime vẫn UID/GID `1000:1000`.

6. **Validation trước start:** mở bản restore bằng `better-sqlite3` với `fileMustExist: true`, kiểm integrity và foreign keys, schema version cùng số share/upload/ID mẫu với recovery manifest; không dump dữ liệu riêng tư. Ví dụ local:

   ```bash
   node --input-type=module - ./data/restore-001/uploader.sqlite <<'VERIFY_JS'
   import Database from 'better-sqlite3';
   const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
   try {
     const integrity = db.pragma('integrity_check');
     if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' ||
         db.pragma('foreign_key_check').length !== 0) throw new Error('Restore validation failed');
     process.stdout.write('Restore integrity OK; schema/data review still required\n');
   } finally { db.close(); }
   VERIFY_JS
   ```

   Docker: giữ body/terminator `VERIFY_JS`, thay dòng đầu bằng `docker run --rm -i --network none --user 1000:1000 --mount type=volume,source=uploader_restore_001,target=/app/data --entrypoint node gdrive-team-uploader:release-001 --input-type=module - /app/data/uploader.sqlite <<'VERIFY_JS'`. Không truyền `--env-file` cho helper; không có OAuth hoặc maintenance. Integrity OK chỉ kiểm cấu trúc, không chứng minh mọi dữ liệu nghiệp vụ đều đủ hay backup luôn mới.
7. Chỉ sau validation và phê duyệt: đổi Compose `volumes.uploader_data.name` từ `uploader_data` thành volume mới `uploader_restore_001` (hoặc Docker CLI `source=`); giữ mount `/app/data`, DB path và keys tương ứng. Đảm bảo container cũ đã dừng, recreate duy nhất một app bằng image tương thích. Kiểm live/ready, login lại, shares/uploads; đối chiếu trạng thái Google dưới quyền operator trước khi mở lại traffic. Giữ volume cũ đến khi restore được chấp nhận, không tự cleanup.

**English restore/rollback:** Stop ingress, all writers and automatic restarts. Retain the failed DB/volume for investigation; validate the snapshot's provenance/checksum/schema and matching secret versions offline. Restore a completed online snapshot into a **new empty** directory/volume, without old WAL/SHM; validate integrity, foreign keys and expected business records before starting one compatible app. Never start an old binary on a migrated DB first. A restore loses later DB writes but does not undo Drive files, account grants/revocations or orphan folders; reconcile privately under owner approval before reopening traffic. A restored OAuth state does not recreate its browser nonce cookie.

## 8. Health checks & troubleshooting / Giám sát

| Probe | Ý nghĩa và cách xử lý |
| --- | --- |
| `GET /health/live` | HTTP 200 `{ "status": "ok" }` nếu HTTP process đáp ứng; không kiểm Google hay chứng minh DB khỏe. Dùng cho liveness, không gắn restart vào lỗi Google. |
| `GET /health/ready` | HTTP 200 khi app không stopping, SQLite `SELECT 1` chạy được và **chưa có account** (cho setup), hoặc có ít nhất một account usable với cached root check thành công còn hạn; nếu không trả HTTP 503 `{ "status": "unavailable" }`. Không chứng minh tất cả account/link khỏe. / 200 permits first-run setup with no accounts, or requires at least one usable account with a fresh successful root check; it does not prove all accounts/links work. |

Maintenance refresh root/account và các folder active lúc startup rồi mỗi 60 giây (không overlap), cache readiness/quota 120 giây; health probe không tự gọi Google và không phải full integrity/quota check. Quota không biết (`quota: null`) khác không công bố hạn mức (`limit: null`) và khác 0 bytes; quota/cache là advisory, không thay admission hoặc verify. Token revoke/expiry không nhất thiết được phản ánh tức thì. Healthcheck Docker mỗi 30 giây, timeout 5 giây, retries 3, start period 30 giây; unhealthy cần alert/triage, không auto-restart loop khi OAuth hoặc Google lỗi.

Sau khi operator đã khởi chạy dịch vụ:

```bash
curl --fail --silent --show-error http://127.0.0.1:3000/health/live
curl --fail --silent --show-error http://127.0.0.1:3000/health/ready
curl --fail --silent --show-error https://uploader.example.com/health/live
curl --fail --silent --show-error https://uploader.example.com/health/ready
docker inspect --format '{{.State.Health.Status}}' gdrive-team-uploader
```

Public probe còn kiểm đường DNS/TLS/tunnel; nếu local OK, public lỗi thì kiểm connector/DNS/certificate/cache trước. 503 kéo dài: kiểm network outbound tới Google, folder thuộc owner và được app cấp quyền, External Testing token có thể hết hạn sau 7 ngày, token revoke, maintenance errors, disk full/quyền volume. Sai key/pepper/password/DB path thường làm startup thoát nên cả liveness cũng không đáp ứng. Không rotate key để chữa lỗi readiness. Logs cần redacted; không in `.env`, request body, cookie, callback query hay resumable URL. Giám sát disk/WAL growth, backup freshness, restore drill, 429/5xx và shutdown timeout riêng; `/health/ready` không thay các kiểm tra này.
