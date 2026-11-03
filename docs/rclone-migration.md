# Rclone migration runbook — bảo toàn dữ liệu cũ

## 1. Phạm vi và giới hạn

Đây là quy trình chuẩn bị cho operator, **không phải quyền copy dữ liệu**. Task viết tài liệu không chạy rclone, đọc config/token, consent OAuth, copy hay thay đổi Drive. Migration execution là task riêng, cần approval D4 (§6); quyền inventory không bao gồm quyền copy hoặc cleanup.

- Rclone chỉ chạy trên máy operator, độc lập với uploader. Không thêm vào dependency, Docker image, backend, job định kỳ hoặc shell-exec từ input người dùng; không import dữ liệu migration vào SQLite của uploader.
- Dùng **OAuth client/remote riêng cho rclone**, tách khỏi client và token uploader. Không đưa rclone credential vào `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` hoặc `.env.google-setup`. Uploader giữ scope `drive.file`; xem [Google setup](google-setup.md).
- Không sử dụng `sync`, `move`, `delete`, `purge` hoặc `dedupe` trong quy trình này, kể cả `dedupe rename` để sửa nguồn. Không tự động đổi tên, ghi đè, gộp bản trùng hoặc xóa nguồn/bản gốc của người gửi.
- Copy tạo **Drive ID mới ở đích**, không giữ nguyên ID nguồn. “Bảo toàn mọi ID” nghĩa là mỗi ID nguồn trong phạm vi có một bản đích riêng và mapping kiểm chứng được; không bỏ một ID chỉ vì trùng tên, size hoặc hash.
- `root_folder_id` chỉ định vị thư mục cho remote, không cấp quyền hoặc bypass ACL. Copy được bằng rclone không chứng minh folder đã được uploader cấp quyền dưới `drive.file`.

Mọi remote, path và ID trong hướng dẫn là placeholder. Không lấy folder ID từ lịch sử làm đích mặc định cho các link upload mới.

## 2. Chuẩn bị chỉ đọc

Operator xác nhận trước khi kết nối dữ liệu:

1. Tài khoản nguồn, tài khoản copy, owner đích dự kiến và hai root folder ID chính xác. Nguồn/đích phải tách biệt; không copy vào chính nguồn hoặc cây con của nguồn. Ghi rõ phạm vi, có/không gồm từng thư mục con; không âm thầm bỏ file bị lỗi hoặc trashed.
2. Rclone đã được cài và được duyệt trên máy operator. Đối chiếu phiên bản thực tế với [Drive backend](https://rclone.org/drive/) và [hướng dẫn client ID riêng](https://rclone.org/drive/#making-your-own-client-id). Cảnh báo shared client trong lịch sử không xác nhận remote hiện còn dùng được; không dựa vào mốc retirement cũ. Nếu đang dùng client mặc định/dùng chung, dừng để thiết lập client riêng qua luồng được duyệt, không tự thay credential đang dùng.
3. Operator kiểm client ID, account, scope và root của từng remote trong môi trường riêng tư; worker không mở `rclone.conf`. Chỉ cấp quyền tối thiểu cho giai đoạn đã duyệt, ưu tiên read-only cho inventory; không tự mở rộng scope để vượt lỗi ACL. OAuth/ghi cấu hình cần consent riêng.
4. Chọn nơi lưu evidence riêng tư, ngoài repository, với quyền truy cập hạn chế. Mỗi lần inventory dùng bộ file mới, không ghi đè snapshot trước. Filename, path, ID, owner và log đều có thể là dữ liệu cá nhân; không đưa raw inventory/config vào Git, chat, CI, issue hoặc PR. Không bật HTTP dump/debug chứa credential.

Các lệnh trợ giúp sau không xác nhận quyền Drive; operator phải kiểm flag trên phiên bản đang dùng trước khi chạy mẫu bên dưới:

```sh
rclone version
rclone lsjson --help
rclone copy --help
rclone help backend drive
```

Nếu rclone/flag khác tài liệu, remote không rõ account/root, hoặc có lỗi auth, dừng. Không in token/config để chẩn đoán và không retry consent mù.

## 3. Inventory theo Drive ID — nguồn và đích

### 3.1 Thu thập đầy đủ, không chỉ danh sách path

Lập snapshot read-only cho **cả nguồn và đích trước preview**, gồm root, tất cả folder và file trong phạm vi. Có thể dùng lệnh sau làm danh sách ứng viên trên terminal riêng của operator:

```sh
rclone lsjson "MIGRATION_SOURCE:" --recursive --hash
rclone lsjson "MIGRATION_DESTINATION:" --recursive --hash
```

`MIGRATION_SOURCE` và `MIGRATION_DESTINATION` là tên hai remote đã được operator kiểm root; không chạy nguyên placeholder. Lưu output bằng cơ chế riêng tư, không ghi đè evidence. Theo [lsjson reference](https://rclone.org/commands/rclone_lsjson/), `--hash` yêu cầu hashes khả dụng; nó **không tạo checksum cho file không có checksum**. Kiểm từng dòng có Drive `ID`; không dùng `Path` làm khóa và không giả định output này đã đầy đủ.

**Inventory rclone chỉ là ứng viên, chưa đủ để duyệt copy:** path có thể mơ hồ khi Drive có tên trùng; folder trùng tên có thể che cây con; cách rclone xử lý shortcut có thể khác bản ghi shortcut gốc. Phải đối chiếu bằng công cụ Drive API read-only đã được duyệt, liệt kê con theo **parent ID**, đi hết mọi trang `files.list` và duyệt từng folder ID riêng. Đọc metadata của root và từng ID; không chỉ tra một file theo tên. Repo không có collector/migration runner làm bước này; nếu chưa có công cụ được duyệt, dừng thay vì coi `lsjson` là bằng chứng đầy đủ.

Inventory phải bao gồm ID của shortcut gốc và metadata đích của shortcut riêng biệt; không thay shortcut ID bằng target ID. Ghi rõ mục ngoài phạm vi, mục không truy cập được và mọi lỗi listing. HTTP lỗi, trang chưa đọc hết, ID bị thiếu, hoặc chỉ có tổng số file từ UI đều không đạt gate.

### 3.2 Manifest riêng tư bắt buộc

Giữ bảng entity theo khóa `(side, drive_file_id)` và bảng quan hệ parent/child theo ID; không gộp hai entity cùng tên hoặc cùng hash. Tối thiểu lưu:

| Nhóm | Trường/bằng chứng cần có |
| --- | --- |
| Snapshot | Run ID, thời điểm UTC, rclone version, remote alias, root folder ID, phạm vi, kết quả phân trang và lỗi. Không chứa token/client secret. |
| Danh tính/cấu trúc | Drive `id`, `name` nguyên bản, `mimeType`, `parents` theo ID, path hiển thị, trạng thái `trashed`; folder cũng có bản ghi riêng. Path chỉ là nhãn, không phải danh tính. |
| Nội dung | `size` theo byte chính xác, không làm tròn; checksum và tên thuật toán (`md5Checksum`, SHA-1/SHA-256 nếu API có). Ghi `missing`/`unavailable` rõ ràng, không thay bằng chuỗi rỗng hoặc size. |
| Quyền/owner | Owner permission ID, loại My Drive/Shared Drive, `capabilities.canCopy`, khả năng download khi cần và khả năng thêm con của folder đích; policy hạn chế copy/download và quota liên quan. Không suy ra từ nhãn Editor. |
| Shortcut | `shortcutDetails.targetId`, loại target, quyền truy cập target và resource-key requirement nếu có; phân biệt shortcut với file nội dung. |
| Tính ổn định | `modifiedTime`/`version` khi có, thời điểm lấy hash; ghi thay đổi trong lúc inventory. Snapshot không phải transaction khóa Drive. |
| Kế hoạch/đối soát | Source ID, source parent ID, destination parent ID, tên đích đã duyệt, destination ID sau copy, byte/hash so sánh, owner thực tế và trạng thái/exception có người duyệt. |

Folder là cấu trúc nên không yêu cầu checksum nội dung; giữ mapping folder ID và kiểm quan hệ cha/con. Với mọi **file nội dung**, thiếu size/checksum là exception bắt buộc dừng (§4). Google-native document, shortcut và bản export không được giả định có cùng size/hash hoặc cùng định dạng.

Tổng hợp riêng số **unique source file IDs**, folder IDs, shortcut IDs, tổng byte của file có size, số checksum có/thiếu và exception list. Không tính tổng tên/path thay cho tổng ID; không tính file thiếu size bằng 0.

## 4. Gate bắt buộc: collision, checksum, shortcut và quyền

**Phát hiện tên trùng hoặc thiếu checksum thì dừng trước preview/copy để duyệt collision policy.** Áp dụng cho tên lặp ở nguồn, folder cha trùng tên, path trùng sau ánh xạ và tên/path đã có ở đích; không mặc nhiên bỏ qua tên lặp ở các folder khác nhau. Cùng size, cùng hash hoặc một mẫu MD5 bằng nhau không cho phép gộp ID và không chứng minh toàn bộ migration đầy đủ.

Lập collision/exception list chứa mọi source ID liên quan và chờ owner duyệt từng trường hợp:

| Điều kiện dừng | Cần quyết định/bằng chứng trước khi tiếp tục |
| --- | --- |
| Trùng tên/path, kể cả folder hoặc file đã có ở đích | Mapping ID-aware giữ mỗi source ID thành một bản riêng, tên/path đích không đụng nhau. Có thể duyệt nhánh/tên đích phân biệt bằng source ID; không đổi nguồn hoặc tự chọn “bản mới nhất”. |
| Thiếu checksum/size, hash khác thuật toán hoặc checksum không khớp | Phương án kiểm nội dung riêng được duyệt theo từng ID. Không fallback size-only, không coi tên/mtime là checksum; Google-native/export cần kế hoạch riêng. Chưa đủ bằng chứng thì giữ trạng thái blocked/unverified. |
| Shortcut hoặc target không truy cập được | Xác định giữ shortcut hay copy nội dung target, quyền/resource key và cách xác minh tương ứng. Không tự dereference hoặc bỏ qua shortcut; thiếu checksum vẫn cần duyệt như trên. |
| `canCopy` không true, policy cấm copy/download, owner hoặc quota chưa rõ | Chủ dữ liệu xác nhận quyền và API/policy cho phép; Editor không đủ. Không thử bypass ACL, scope, quota hoặc tự chuyển sang download/upload. |
| Listing lỗi/thiếu trang, cây nguồn thay đổi, root/parent không chắc chắn | Thu thập snapshot mới và đối soát mọi ID. Không tiếp tục dựa trên inventory cũ. |

Approval collision không có nghĩa được chạy bulk path-copy. Trước khi tiếp tục phải có một trong hai phương án được duyệt:

- Manifest ID-aware cùng công cụ thực thi đã review, chọn chính xác từng source ID, bảo toàn mapping và không overwrite. **Repo hiện không có công cụ này**; không tự ghép API/script để chạy trong task tài liệu.
- Owner chuẩn bị một tập nguồn staging không phá hủy, ánh xạ riêng mọi source ID sang path không mơ hồ. Việc tạo staging là mutation cần quyền riêng; giữ nguyên originals và lập lại inventory cho cả originals, staging và đích.

Không dùng cờ bỏ qua file đã tồn tại, so sánh size-only, hay cơ chế tự chọn duplicate để “làm hết lỗi”. Nếu không thể bảo toàn tất cả ID, dừng; exception bị loại khỏi phạm vi chỉ khi owner duyệt rõ và báo cáo không được gọi là bảo toàn toàn bộ nguồn ban đầu.

## 5. Preview sau khi các gate đạt — chưa được copy

Chỉ với mapping đã duyệt, path không mơ hồ và snapshot còn ổn định, operator mới có thể dùng preview theo [copy reference](https://rclone.org/commands/rclone_copy/):

```sh
rclone copy "MIGRATION_SOURCE:" "MIGRATION_DESTINATION:" --dry-run
```

Mẫu này chỉ dành cho hai remote có root đúng phạm vi đã duyệt, không phải lệnh cho manifest ID-aware tùy chỉnh. Nếu collision cần công cụ riêng thì dừng ở kế hoạch công cụ đó, không chạy mẫu path-copy này.

- Giữ nguyên `--dry-run`; tài liệu này **không cấp quyền bỏ cờ** và không cung cấp lệnh copy thật. Không thêm cờ overwrite hoặc tự xử lý duplicate.
- Preview chỉ dự đoán thao tác theo cách rclone nhìn path; nó không chứng minh completeness, checksum, owner đích hoặc server-side copy thực sự thành công. Kiểm mỗi dự kiến copy/skip/error với source ID trong manifest; skip chưa giải thích được là lỗi gate.
- Lưu preview riêng tư đã duyệt, tổng số ID/byte dự kiến và exception list. Nếu source/destination thay đổi, inventory và approval hết hiệu lực cho phần bị ảnh hưởng; snapshot lại trước khi tiếp tục.

## 6. Approval D4 và execution riêng

Trước bất kỳ copy thật nào, owner/operator phải duyệt bằng văn bản, không gửi credential:

- [ ] Chỉ cần uploader mới hay thực sự cần migration dữ liệu cũ; nguồn/đích, account, root IDs, owner đích và phạm vi chính xác.
- [ ] Client rclone riêng, quyền đọc/copy, quota và ảnh hưởng tới người đang sử dụng Drive; có khoảng thời gian ổn định dữ liệu hoặc cơ chế phát hiện thay đổi.
- [ ] Manifest đầy đủ theo ID; từng collision/thiếu checksum/shortcut có quyết định, mapping và tiêu chí kiểm được duyệt. Không còn lỗi listing hoặc exception chưa xử lý trước execution.
- [ ] Công cụ/lệnh thực thi cụ thể đã review, không overwrite và có checkpoint theo source ID. Retry phải kiểm destination ID đã ghi trước, tránh tạo bản copy thừa khi kết quả API chưa rõ; không retry mù hoặc tự cleanup.
- [ ] Chỉ server-side copy khi API/permissions thực sự cho phép. Khác remote/account không mặc nhiên copy server-side được; **không fallback download/upload hàng chục GB** hoặc dùng cờ cho phép cross-config copy nếu chưa duyệt riêng băng thông, disk, quyền và rủi ro.
- [ ] Quyền live copy tách khỏi mọi quyền cleanup. Quy trình này không bao gồm xóa nguồn, xóa bản đích hoặc originals của người gửi, dù copy có vẻ thành công.

Thiếu bất kỳ mục nào: trạng thái **prepared/blocked, not migrated**. Không suy ra approval copy từ yêu cầu setup, inventory hoặc preview.

## 7. Xác minh sau execution được duyệt

Operator của task execution lấy inventory đích mới bằng Drive ID/API và đối soát với snapshot nguồn cùng journal copy, không chỉ chạy lại listing theo tên:

1. Mỗi source file ID trong phạm vi có đúng một destination ID riêng theo mapping; không dùng cùng destination ID để đánh dấu hai source IDs đã bảo toàn. Đối soát mapping folder/parent, MIME, tên đích đã duyệt và trạng thái chưa trashed.
2. So byte chính xác và checksum cùng thuật toán cho từng file có checksum. Cùng size không đủ; thiếu checksum hoặc export/shortcut chỉ được đánh giá theo phương án riêng đã duyệt, không ghi checksum verification là pass khi chưa thực hiện.
3. Đọc owner thực tế của từng bản đích, kiểm parent đúng và đích không phải Shared Drive nếu đã duyệt My Drive. Không suy ra ownership từ folder ID, account đăng nhập, preview hoặc một file mẫu.
4. So số unique source IDs đã ánh xạ, số destination IDs mới và tổng byte; phân loại file/folder/shortcut riêng. Mọi thiếu ID, hash lệch, ID đích thừa/không rõ, file skip hoặc nguồn đổi đều chặn kết luận hoàn tất. Tổng count/byte bằng nhau vẫn không thay thế đối soát từng ID.
5. Chốt exception list với source ID, lý do, bằng chứng, người duyệt và trạng thái verified/blocked/unverified/out-of-scope rõ ràng. Báo cáo chia sẻ chỉ gồm số tổng hợp và kết luận redacted; giữ mapping/log đầy đủ trong kho evidence riêng tư.

Chỉ báo hoàn tất phạm vi đã duyệt khi mọi ID trong phạm vi đạt tiêu chí đã thống nhất; nêu riêng giới hạn của kiểm chứng thiếu checksum. **Giữ nguyên nguồn và originals sau xác minh**. Bất kỳ cleanup sau này cần task và approval độc lập, không là bước tiếp theo tự động của migration.

`GoogleDriveAdapter.verifyFile` trong [server/google.ts](../server/google.ts) kiểm metadata của upload do uploader tạo (ID, tên, MIME, size, parent, owner và app properties), không kiểm checksum nội dung và không phải công cụ xác minh migration. Bootstrap/readiness của uploader cũng không chứng minh dữ liệu cũ đã copy đủ.
