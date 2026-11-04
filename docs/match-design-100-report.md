# match-design-100 — handoff

## Kết quả

Đã chỉnh cả bốn màn theo mẫu, giữ logic upload, PIN, xác minh Drive, idempotency/retry tạo thư mục và dữ liệu thật. Không commit, không cài dependency, không sửa bốn file thiết kế. Các thay đổi có sẵn trong working tree được giữ nguyên.

Không tuyên bố pixel-perfect 100%: chưa chạy image-diff giữa mẫu tĩnh và app với cùng toàn bộ dữ liệu/trạng thái. Các chi tiết bổ sung của sản phẩm thật vẫn ảnh hưởng chiều cao, khoảng cách và dòng xuống hàng.

## Đối chiếu tám mục

1. **Theme:** thay select bằng `.seg`, group `Giao diện`, ba button `aria-pressed`; không còn nhãn nhìn thấy. Giữ localStorage, theme auto theo OS; browser test kiểm tra đổi OS và reload.
2. **Logo:** chữ gather 28px/800, chấm lime 13px viền 2px sau chữ; mono TEAM DRIVE / QUẢN TRỊ. Các mẫu khai báo `.logo i` nhưng không đặt i trong markup; đã ưu tiên yêu cầu rõ ràng của brief để thêm chấm.
3. **Admin tabs:** `/admin` và `/admin/activity`, link thật, pushState/popstate, active pill, logout portal ở header. SPA fallback chỉ mở rộng cho route activity hợp lệ. Insights unmount khi rời activity; tất cả polling cũng dừng khi document hidden. Giữ form tạo link mounted nhưng hidden khi xem activity để không làm mất snapshot retry/idempotency.
4. **Làm quen:** destination pill với nhãn mực/lime, note muted bên cạnh, bốn tile gradient aria-hidden, form 40px và nút full width có mũi tên ngang. Giữ dòng note bổ sung, PIN điều kiện và trạng thái disabled/loading thật; vì vậy không luôn giống ảnh mẫu đã điền sẵn PIN/tên.
5. **Gửi file:** bỏ editorial khỏi workspace, greeting h1, chip tên link trên header; dashed dropzone/icon 64px, summary tối, percent mono 56–96px và ký hiệu lime, status chip, track 12px, dl bốn metrics, counts mono, concurrency segment và ghost clear. File thumbnail 64px/14px, track 8px, nút 44px, chips ok/bad/neutral, lỗi dùng danger #7A2414 ở sáng. Giữ thông báo selection, hướng dẫn clear/cancel, giá trị đã xác minh / tổng và nút bỏ khỏi danh sách; đây là khác biệt chủ ý so với mẫu.
6. **Link chia sẻ:** hàng link bỏ icon folder phụ, title 22px, status/PIN chips, URL mono, copy lime; refresh chuyển lên heading. Form tối, input trắng 52px; giữ radio auto/manual và recovery với viền sáng/lime. Form cao hơn mẫu vì tính năng nơi lưu và thông tin recovery bắt buộc giữ lại.
7. **Hoạt động:** bộ lọc → KPI tối → người upload → giám sát → Drive. KPI mono, tổng dung lượng lime, phạm vi trên title và timestamp bên phải; table scroll viền/bo 18px, header mono nền #F4F3EC, server/telemetry chips, Drive chip/dl ba cột/warning vàng. Giữ caption bảng nhìn thấy, uploader key, timestamp và phân trang đầy đủ của app thật; vị trí một số hướng dẫn và chiều cao khác mẫu. KPI flex-wrap đúng cơ sở 170px của mẫu, nên mục thứ sáu có thể xuống hàng ở container 1176px.
8. **Dark/accessibility:** token dark/auto, font tự host sẵn có, focus-visible, reduced-motion và forced-colors được giữ/bổ sung. Browser test pass tại 768/600/400/360px, không tràn ngang ở onboarding/admin; test sender mobile/keyboard/forced-colors pass. Kiểm tra contrast >=4.5 cho bảy selector đại diện trong cả sáng/tối; chưa audit tự động mọi tổ hợp trạng thái.

## Kiểm thử cuối

- `npm run typecheck`: pass.
- `npm run lint`: pass.
- `npm test`: 37 files pass, 892 tests pass, 3 skipped.
- `npm run build`: pass; bundle chứa Bricolage Grotesque và JetBrains Mono WOFF2 tự host.
- `npm run test:e2e`: 33 Chromium tests pass.
- `git diff --check`: pass.

Các lượt đầu phát hiện assertion cũ của select/progressbar và một test DB dùng hai clock khác nhau. Đã cập nhật assertions theo group/chip, đồng bộ clock của connection thứ hai với NOW trong test quota; không đổi logic database.

## Bằng chứng

- `tests/admin-v2.test.tsx`: activity-only polling, abort khi rời activity, pause/resume theo visibility.
- `tests/app.test.ts`: GET /admin/activity và /admin/activity/ trả SPA; route lạ vẫn 404.
- `tests/e2e/v2.spec.ts`: test `design: segmented themes, responsive screens, SPA history and activity-only polling` kiểm tra theme persistence/OS, kích thước logo/title/percent, route reload/back/forward, polling và pageerror; kiểm tra contrast đại diện.
- Screenshot do test tạo dưới `test-results/v2-design-segmented-themes-631a6-y-and-activity-only-polling-chromium/`: `01-lam-quen.png`, `02-gui-file.png`, `03-admin-link.png`, `04-admin-hoat-dong.png`, `04-admin-dark.png`. Đây là artifact test (có thể bị ghi đè ở lần chạy sau), không phải baseline pixel comparison. Đã xem các ảnh qua Read.

## Giới hạn còn lại

Cần vòng visual-diff với dữ liệu/trạng thái tương đương mẫu nếu tiêu chí nghiệm thu là khớp từng pixel. Hiện có các khác biệt chủ ý nêu ở mục 4–7 để giữ tính năng/văn bản thật, và admin giữ theme control dù mẫu admin không hiển thị control này. E2E hiện chỉ cấu hình Chromium; không có kết quả Firefox/WebKit hay Google Drive live trong task này.
