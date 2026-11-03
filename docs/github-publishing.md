# GitHub publication runbook

## 1. Phạm vi và điều kiện dừng

Tài liệu này chuẩn bị publication mã nguồn, **không phải quyền thực hiện**. Worker không commit, tạo repository, push, consent OAuth hoặc deploy. Chưa xác nhận GitHub auth, remote hay repository của owner. Tại thời điểm lập kế hoạch, repo chưa có commit và source là untracked; operator phải kiểm lại, không coi đây là baseline đã được review.

Phân tách rõ:

- **Prepare / verify** (§2–5): kiểm file, secret scan, QA và ghi bằng chứng đã redacted. Không stage hoặc publish.
- **Approval gate D2** (§6): owner duyệt owner/name, private/public, quyền initial commit, tạo repository và push riêng biệt. Khuyến nghị private lúc đầu, nhưng không tự chọn thay owner.
- **Publication** (§7): chỉ operator/dispatcher được duyệt mới chạy từng bước. Dừng nếu bất kỳ gate nào chưa đạt, quyền chưa rõ, remote không trống hoặc file đã đổi sau review.

Publication mã nguồn không chứng minh upload Google Drive thật, không cấp quyền deploy. Quy trình runtime nằm ở [operations.md](operations.md), Google credentials ở [google-setup.md](google-setup.md). Không đưa secret runtime vào GitHub Actions để làm CI xanh.

## 2. Inventory toàn bộ candidate files — trước khi stage

Chạy tại repo root trong terminal riêng của operator; không gửi output chứa đường dẫn cá nhân lên chat hoặc log công khai:

```sh
git status --short --branch --untracked-files=all
git ls-files --cached
git ls-files --others --exclude-standard
git ls-files --others --ignored --exclude-standard
git diff --stat
git diff --cached --stat
git remote -v
```

- `git diff` trống **không chứng minh source sạch**: diff không hiển thị nội dung file untracked, đặc biệt trước initial commit. Xem nội dung từng file trong danh sách candidate bằng editor; giữ một allowlist đường dẫn cụ thể bên ngoài repo. Không tự động stage toàn bộ thư mục.
- Kiểm cả tracked/staged và untracked text, source, fixtures, docs, `.env.example`, `.github/`, cấu hình npm nếu có, `package.json`, `package-lock.json` và mọi artifacts dự định publish. Bao gồm file ẩn, symlink, file nhị phân hoặc archive nếu xuất hiện; không theo symlink ra ngoài repo hoặc đưa archive chưa kiểm lên GitHub. File tải về/archive phải được kiểm trong thư mục mới riêng, không chạy script từ chúng.
- Danh sách ignored chỉ để kiểm ranh giới; `.gitignore` không loại bỏ file đã tracked và không phải secret scanner. Dữ liệu cá nhân ngoài candidate không được copy vào review bundle. Xác nhận `.env`, `.env.google-setup`, JSON OAuth, rclone.conf, key/PEM, SQLite/WAL/SHM, `data/`, build/test artifacts, HAR và log không nằm trong allowlist. Không đọc/in token để chứng minh điều này.
- Xác minh ignore rules bằng tên đường dẫn, không cần mở credential:

```sh
git check-ignore -v -- .env .env.google-setup credentials.json client_secret.json data/uploader.sqlite test-results/example.log
```

- Kiểm mọi URL trong lockfile: registry/package source phải được duyệt, không chứa userinfo, PAT, query token hoặc địa chỉ registry riêng không được phép công bố. Kiểm fixtures/docs không chứa email, Drive folder/file ID thật, URL share hoặc resumable capability. `.env.example` chỉ placeholders; GitHub private vẫn không phải secret store.
- Không dùng `git add .`, stage thư mục, wildcard, force-add ignored files, `git clean`, reset hoặc xóa source để làm working tree sạch. Mọi file mới phát sinh sau inventory phải quay lại review/scan.

## 3. Secret scan trước publication

Operator dùng secret scanner đã được phê duyệt và cài sẵn, ví dụ **Gitleaks v8.19+** hỗ trợ subcommand `dir`. Nếu chưa có scanner, dừng xin phê duyệt công cụ/cài đặt; worker không tự cài dependency. Chạy cục bộ, không tải source lên dịch vụ scan bên ngoài.

```sh
gitleaks version
gitleaks dir . --redact=100 --no-banner --exit-code=1
```

`gitleaks dir .` là filesystem scan để phủ cả untracked files; chỉ chạy `gitleaks git` hoặc scan diff là không đủ trước initial commit. Operator phải xác nhận phạm vi scan gồm tất cả candidate files (cả file ẩn, fixtures, docs, artifacts và lockfile URLs), xem skip/size/binary/archive limits của phiên bản đã duyệt và kiểm thủ công phần không được scanner hỗ trợ. Không thêm allowlist rộng để bỏ qua finding; nếu dùng cấu hình/ignore của scanner thì review cả các ngoại lệ trước khi tin kết quả. Không theo symlink hoặc quét credential bên ngoài repo.

Nếu đã có commit/history, **bổ sung** scan mọi ref local, không thay thế filesystem scan:

```sh
gitleaks git . --log-opts="--all" --redact=100 --no-banner --exit-code=1
```

Không chạy history scan trên repo chưa có commit rồi coi lỗi đó là pass. Scan thoát khác 0, finding chưa phân loại, file bị skip hoặc lỗi công cụ đều chặn publication. Chỉ chấp nhận false positive khi security reviewer ghi lý do cụ thể; không lưu allowlist chứa secret. Scanner không bảo đảm phát hiện mọi credential hoặc dữ liệu cá nhân, nên vẫn cần review thủ công §2.

Nếu phát hiện credential thật: **dừng publication**, thu hồi/rotate credential trước khi tiếp tục, loại khỏi candidate và xử lý bản sao/history theo kế hoạch được owner duyệt; scan lại. Không chỉ đổi repository thành private hoặc xóa file ở commit mới để coi đã xử lý. Không in secret, full capability URL, raw finding hay token vào manifest, issue hoặc PR. `--redact=100` che giá trị tìm thấy nhưng đường dẫn/metadata vẫn có thể riêng tư; chỉ ghi scanner/version, phạm vi, exit status và kết luận redacted, không commit báo cáo thô.

## 4. CI contract: không live test, không production secrets

Workflow: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

- Trigger `push` và `pull_request`; không dùng `pull_request_target` chạy mã PR. Chỉ GitHub-hosted runner `ubuntu-24.04`, không chạy PR trên self-hosted runner có quyền nội bộ.
- Quyền workflow duy nhất `contents: read`; checkout `persist-credentials: false`. Actions được pin bằng full commit SHA; khi cập nhật phải kiểm nguồn/tag tương ứng và review lại contract tests.
- Matrix Node `22.22.2` và `24.15.0` là hai phiên bản tối thiểu trong `package.json` engines `^22.22.2 || ^24.15.0`. Khi đổi engines phải cập nhật matrix/test cùng lúc; xem xét security patch mới trong các major được hỗ trợ, không hạ engines để vượt lỗi.
- Dùng `npm ci --include=dev --engine-strict` với `package-lock.json`, không `npm install` hoặc tự sửa lockfile trong CI. Cache npm keyed theo lockfile, không cache runtime DB, `.env`, `node_modules` hay credential. Lifecycle script của dependency vẫn chạy (cần native `better-sqlite3`); review lockfile/supply chain và chỉ chạy trên runner dùng một lần, không có production credentials.
- Thứ tự gate: `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`. Không `continue-on-error`, deploy/publish job hay upload artifacts chứa dữ liệu nhạy cảm.
- `RUN_LIVE_TESTS: '0'`; test thường dùng fixture/mock và loại `tests/live-*.test.ts`. Không chạy `npm run test:live`, Google bootstrap/connect, OAuth hoặc request với Drive production credentials trên PR. Không thêm `secrets.*`, environment production, credential Google, SSH key, PAT, secret build args hay `VITE_*` secret. Frontend build có thể public mọi biến `VITE_*`.
- CI này không chạy Playwright E2E và không tự cài Chromium. Gate `npm run test:e2e` phải được operator/QA chạy riêng khi browser đã có hoặc việc cài browser được duyệt. E2E hiện là mock/in-process, không thay thế kiểm upload Google thật có consent riêng.

Một CI xanh chỉ chứng minh các gate offline trên source đó; không chứng minh GitHub publication đã diễn ra, Google setup thành công hoặc production sẵn sàng.

## 5. Verify cục bộ và bằng chứng

Dùng Node đúng engines, workspace không có credential production. Nếu cần cài dependency đã khai báo, operator chỉ chạy `npm ci --include=dev --engine-strict` sau khi được duyệt cài; không thêm package để vượt gate.

```sh
npm test -- tests/github-publishing.test.ts
npm run typecheck
npm run lint
npm test
npm run build
```

Chỉ chạy `npm run test:e2e` khi đáp ứng điều kiện browser ở §4. Không chạy live tests trong quy trình publication này. Lưu kết quả thực tế (pass/fail/blocked), phiên bản Node/scanner, danh sách candidate đã duyệt và lý do gate nào chưa chạy; không khẳng định đã pass nếu chỉ đọc cấu hình. QA/security final gate phải đạt trước approval. Kiểm lại inventory và scan sau test/build vì có thể có artifacts mới.

## 6. Approval gate D2 — trước mọi mutation

Owner xác nhận bằng văn bản, không gửi credential:

- [ ] GitHub owner/org, repo name và visibility **private/public** chính xác; không suy ra từ `package.json` có `private: true`.
- [ ] Quyền tạo repo (hay repo đã tồn tại), initial commit, branch đích và push; mỗi thao tác cần được duyệt rõ, không gồm deploy hoặc tự mở public visibility sau đó.
- [ ] QA/security đã duyệt đúng allowlist, secret scan không còn finding chưa xử lý, không chứa dữ liệu cá nhân; E2E/live gate có trạng thái riêng trung thực.
- [ ] Operator kiểm phiên đăng nhập và quyền tạo/push bằng CLI, không dán PAT vào chat, URL remote hay command history:

```sh
gh auth status
```

Dừng nếu chưa đăng nhập hoặc thiếu quyền; operator xử lý auth trong phiên riêng bằng luồng GitHub được duyệt, không yêu cầu worker lấy token. Không dùng `gh auth token` để in credential. Nếu chưa có D2, kết quả cuối chỉ là **prepared, not published**.

## 7. Publication — chỉ operator sau approval, chưa được thực thi

Các lệnh dưới đây là mẫu có placeholder, không phải script tự chạy. Thay `OWNER/REPO`, `APPROVED_BRANCH` và từng đường dẫn bằng các giá trị đã duyệt; không tự chọn tài khoản hoặc visibility. Sau bất kỳ thay đổi source nào, quay lại scan/QA trước khi tiếp tục.

### 7.1 Stage explicit file list và review lần cuối

Stage từng file đúng allowlist, không directory hay wildcard:

```sh
git add -- path/to/reviewed-file-1 path/to/reviewed-file-2
git diff --cached --name-status
git diff --cached --check
git diff --cached
git status --short --untracked-files=all
```

Xem diff cục bộ, không đưa diff có thể chứa secret vào log công khai. Đối chiếu staged content với allowlist, kết quả scan và QA; scan lại nếu staged/working copy đã đổi. Còn file untracked không đồng nghĩa phải thêm; ghi lý do loại trừ. Trước initial commit phải xác minh không có history ngoài dự kiến; không overwrite history đã tồn tại.

Chỉ khi quyền commit đã duyệt, tạo initial commit với attribution của môi trường:

```sh
git commit -m "Initial reviewed source" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

Nếu sau này mở PR, kết thúc description bằng `🤖 Generated with [Claude Code](https://claude.com/claude-code)` theo hướng dẫn môi trường. Không commit tự động hoặc ký thay owner.

### 7.2 Tạo/kiểm repository đúng đích

Nếu owner đã duyệt **tạo mới private**, dùng mẫu dưới đây; nếu đã có repo, bỏ qua create. Với public, cần approval public riêng rồi dùng `--public` thay `--private`, không tự chọn. Không dùng tùy chọn tự push hoặc tạo README/license/gitignore trên remote trước initial push.

```sh
gh repo create OWNER/REPO --private
gh repo view OWNER/REPO --json nameWithOwner,visibility,url
git ls-remote https://github.com/OWNER/REPO.git
git remote -v
```

Xác nhận repo/visibility đúng và `git ls-remote` thành công, không có refs cho luồng initial publication. Có refs, lỗi auth/network hoặc remote bất ngờ: **dừng**, không force push/overwrite, không tự merge unrelated histories. Kiểm cả fetch và push URL; không thay remote có sẵn một cách âm thầm.

### 7.3 Push chỉ sau xác nhận cuối

Chỉ thêm `origin` nếu chưa tồn tại và đích đã được duyệt; nếu có sẵn phải xác minh đúng cả fetch/push URL trước khi tiếp tục:

```sh
git remote add origin https://github.com/OWNER/REPO.git
git branch --show-current
git log -1 --format=fuller
git status --short --untracked-files=all
```

Branch hiện tại phải đúng `APPROVED_BRANCH`; không tự rename/reset. Sau xác nhận push riêng, đẩy duy nhất branch đã duyệt:

```sh
git push --set-upstream origin APPROVED_BRANCH
```

Không `--force`, `--mirror`, push toàn bộ refs/tags hoặc bypass branch protection. Nếu push bị từ chối thì dừng kiểm lại đích/quyền/history; không tăng quyền hoặc tắt bảo vệ để vượt lỗi.

### 7.4 Sau publication / xử lý sự cố

Operator xác minh commit hash, visibility và file list trên GitHub; xem CI của cả hai Node, chỉ báo publication/CI thành công khi có bằng chứng thực tế. Sau run đầu đạt, cấu hình branch protection/rulesets, yêu cầu review và required checks theo khả năng của repo. Không tự cấu hình deployment hook hoặc thêm production secrets.

Nếu phát hiện secret sau push: chặn publication tiếp, revoke/rotate ngay, thông báo owner/security qua kênh riêng và xử lý Git history/caches/forks theo kế hoạch được duyệt. Revert hoặc chuyển private không thu hồi credential đã lộ. Không tự force-push để che sự cố; không xóa hàng loạt repo/local files. Với lỗi source thông thường, sửa qua review/CI và commit/revert do operator được duyệt thực hiện; đây không phải rollback production.
