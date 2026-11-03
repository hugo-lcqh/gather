import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve('.');
const workflow = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');
const publishingDoc = readFileSync(resolve(root, 'docs/github-publishing.md'), 'utf8');
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  engines: { node: string };
  scripts: Record<string, string>;
};
const lockfile = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8')) as {
  lockfileVersion: number;
  packages: Record<string, { engines?: { node: string } }>;
};
const viteConfig = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');

// Deliberately guard this small, explicit workflow format without adding a YAML
// dependency. These are offline configuration contracts, not a hosted Actions run
// or a substitute for the operator's full secret scan.
const activeWorkflow = workflow.replace(/[ \t]+#.*$/gmu, '');

describe('GitHub Actions offline CI contract', () => {
  it('runs only push and pull_request with a read-only token', () => {
    expect(activeWorkflow).toMatch(/^on:\n  push:\n  pull_request:\n\npermissions:/mu);
    expect(activeWorkflow).toMatch(/^permissions:\n  contents: read\n\n/mu);
    expect(activeWorkflow.match(/^\s*permissions:/gmu)).toHaveLength(1);
    expect(activeWorkflow).not.toMatch(/pull_request_target|workflow_run|workflow_dispatch|write-all|contents:\s*write|id-token:/u);
    expect(activeWorkflow).not.toMatch(/^[ \t]*(?:&|\*|<<:)|\t/mu);
  });

  it('uses disposable hosted runners and bounded, cancellable jobs', () => {
    expect(activeWorkflow).toMatch(/^jobs:\n  checks:\n/mu);
    expect(activeWorkflow.match(/^[ ]{2}[a-zA-Z][\w-]*:[ \t]*$/gmu)).toEqual([
      '  push:',
      '  pull_request:',
      '  checks:',
    ]);
    expect(activeWorkflow).toMatch(/^    runs-on: ubuntu-24\.04$/mu);
    expect(activeWorkflow).toMatch(/^    timeout-minutes: 20$/mu);
    expect(activeWorkflow).toContain('group: ci-${{ github.workflow }}-${{ github.ref }}');
    expect(activeWorkflow).toContain('cancel-in-progress: true');
    expect(activeWorkflow).not.toMatch(/self-hosted|^\s*(?:environment|container|services):/mu);
  });

  it('pins both minimum engine versions and keeps package metadata in sync', () => {
    const ranges = manifest.engines.node.split(' || ');
    for (const range of ranges) expect(range).toMatch(/^\^\d+\.\d+\.\d+$/u);
    const minimumVersions = ranges.map((range) => range.slice(1));
    const matrixLine = activeWorkflow.match(/^        node: \[(.+)\]$/mu)?.[1] ?? '';
    const matrixVersions = [...matrixLine.matchAll(/'([0-9]+\.[0-9]+\.[0-9]+)'/gu)]
      .map((match) => match[1]);
    expect(matrixVersions).toEqual(minimumVersions);
    expect(activeWorkflow).toContain('node-version: ${{ matrix.node }}');
    expect(activeWorkflow).toContain('fail-fast: false');
    expect(lockfile.lockfileVersion).toBe(3);
    expect(lockfile.packages[''].engines?.node).toBe(manifest.engines.node);
  });

  it('pins official actions and does not persist checkout credentials', () => {
    const actions = [...activeWorkflow.matchAll(/^\s+uses: (\S+)$/gmu)].map((match) => match[1]);
    expect(actions).toEqual([
      'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683',
      'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
    ]);
    for (const action of actions) expect(action).toMatch(/^actions\/[a-z-]+@[a-f0-9]{40}$/u);
    expect(activeWorkflow).toMatch(/persist-credentials: false\n          fetch-depth: 1/u);
    expect(activeWorkflow).not.toMatch(/^\s*(?:token|ssh-key|repository|ref):/mu);
  });

  it('installs the lockfile with strict engines then runs every required gate in order', () => {
    const commands = [...activeWorkflow.matchAll(/^\s+run: (.+)$/gmu)].map((match) => match[1]);
    expect(commands).toEqual([
      'npm ci --include=dev --engine-strict',
      'npm run typecheck',
      'npm run lint',
      'npm test',
      'npm run build',
    ]);
    for (const script of ['typecheck', 'lint', 'test', 'build']) {
      expect(manifest.scripts[script]).toBeTruthy();
    }
    expect(activeWorkflow).toMatch(/cache: npm\n          cache-dependency-path: package-lock\.json/u);
    expect(activeWorkflow).not.toMatch(/^\s*(?:if|continue-on-error|defaults|working-directory):/mu);
    expect(activeWorkflow).not.toMatch(/npm install|npm update|npm audit fix|upload-artifact|actions\/cache/u);
  });

  it('supplies only non-secret CI flags and never runs live or deployment commands', () => {
    const envKeys = [...activeWorkflow.matchAll(/^\s+([A-Z][A-Z0-9_]*):/gmu)].map((match) => match[1]);
    expect(envKeys).toEqual(['CI', 'RUN_LIVE_TESTS']);
    expect(activeWorkflow).toMatch(/env:\n      CI: 'true'\n      RUN_LIVE_TESTS: '0'/u);
    const expressions = [...activeWorkflow.matchAll(/\$\{\{\s*(.*?)\s*\}\}/gu)].map((match) => match[1]);
    expect(expressions).toEqual(['github.workflow', 'github.ref', 'matrix.node', 'matrix.node']);
    expect(activeWorkflow).not.toMatch(/secrets\s*[.[]|vars\s*[.[]|GOOGLE_|ADMIN_PASSWORD|SESSION_PEPPER|UPLOAD_URL_ENCRYPTION_KEY|VITE_/u);
    expect(activeWorkflow).not.toMatch(/test:live|test:e2e|playwright|google-bootstrap|google-connect|npm publish|git push|gh repo create/u);
  });

  it('keeps the regular test script separate from Google live tests', () => {
    expect(manifest.scripts.test).toBe('vitest run --config vite.config.ts');
    expect(viteConfig).toContain("const liveTests = process.env.RUN_LIVE_TESTS === '1'");
    expect(viteConfig).toContain("exclude: ['tests/live-*.test.ts', 'tests/e2e/**']");
    expect(viteConfig).toContain('...(liveTests');
  });
});

describe('GitHub publication runbook safety gates', () => {
  it('requires reviewing untracked, staged, ignored and sensitive candidate files', () => {
    for (const command of [
      'git status --short --branch --untracked-files=all',
      'git ls-files --cached',
      'git ls-files --others --exclude-standard',
      'git ls-files --others --ignored --exclude-standard',
      'git diff --cached',
      'git check-ignore -v --',
    ]) expect(publishingDoc).toContain(command);
    expect(publishingDoc).toContain('diff không hiển thị nội dung file untracked');
    for (const item of [
      'fixtures', 'docs', 'artifacts', 'lockfile', '.env.example', '.env.google-setup',
      'rclone.conf', 'SQLite/WAL/SHM', 'HAR', 'symlink', 'resumable capability',
    ]) expect(publishingDoc).toContain(item);
    expect(publishingDoc).toContain('Không dùng `git add .`');
  });

  it('documents redacted filesystem plus history scans and fails closed on findings or skipped files', () => {
    expect(publishingDoc).toContain('gitleaks dir . --redact=100 --no-banner --exit-code=1');
    expect(publishingDoc).toContain('gitleaks git . --log-opts="--all" --redact=100 --no-banner --exit-code=1');
    expect(publishingDoc).toContain('filesystem scan để phủ cả untracked files');
    expect(publishingDoc).toContain('file bị skip hoặc lỗi công cụ đều chặn publication');
    expect(publishingDoc).toContain('không phải secret scanner');
    expect(publishingDoc).toContain('thu hồi/rotate credential trước khi tiếp tục');
    expect(publishingDoc).toContain('không commit báo cáo thô');
    expect(publishingDoc).toContain('worker không tự cài dependency');
  });

  it('separates preparation, approval and explicit publication actions in that order', () => {
    const inventory = publishingDoc.indexOf('## 2. Inventory');
    const scan = publishingDoc.indexOf('## 3. Secret scan');
    const verify = publishingDoc.indexOf('## 5. Verify');
    const approval = publishingDoc.indexOf('## 6. Approval gate D2');
    const publication = publishingDoc.indexOf('## 7. Publication');
    expect(inventory).toBeGreaterThan(0);
    expect(scan).toBeGreaterThan(inventory);
    expect(verify).toBeGreaterThan(scan);
    expect(approval).toBeGreaterThan(verify);
    expect(publication).toBeGreaterThan(approval);
    const beforePublication = publishingDoc.slice(0, publication);
    expect(beforePublication).not.toMatch(/^git (?:add|commit|push|remote add)\b|^gh repo create\b/mu);
    expect(publishingDoc.indexOf('\ngit add -- ')).toBeGreaterThan(publication);
    expect(publishingDoc.indexOf('\ngit commit ')).toBeGreaterThan(publication);
    expect(publishingDoc.indexOf('\ngh repo create ')).toBeGreaterThan(publication);
    expect(publishingDoc.indexOf('\ngit push ')).toBeGreaterThan(publication);
    expect(publishingDoc).toContain('chưa được thực thi');
    expect(publishingDoc).toContain('prepared, not published');
  });

  it('requires identity, visibility, staged review and empty-remote checks without printing tokens', () => {
    for (const contract of [
      'owner/org', 'repo name', 'private/public', 'gh auth status', 'không dán PAT',
      'git add -- path/to/reviewed-file-1 path/to/reviewed-file-2',
      'git diff --cached --name-status', 'git diff --cached --check',
      'gh repo view OWNER/REPO --json nameWithOwner,visibility,url',
      'git ls-remote https://github.com/OWNER/REPO.git',
      'git remote -v', 'git push --set-upstream origin APPROVED_BRANCH',
      'không force push/overwrite', 'Không `--force`, `--mirror`',
    ]) expect(publishingDoc).toContain(contract);
    expect(publishingDoc).not.toMatch(/^gh auth token\b|^git push .*--(?:force|mirror)|^git add \./mu);
    expect(publishingDoc).toContain('Co-Authored-By: Claude Code <noreply@anthropic.com>');
  });

  it('distinguishes offline gates, browser prerequisites and real production readiness', () => {
    for (const contract of [
      'npm run typecheck', 'npm run lint', 'npm test', 'npm run build',
      'npm run test:e2e', 'không tự cài Chromium', 'không thay thế kiểm upload Google thật',
      'không production secrets', 'không phải quyền thực hiện',
      'Worker không commit, tạo repository, push',
      'Revert hoặc chuyển private không thu hồi credential đã lộ',
    ]) expect(publishingDoc).toContain(contract);
    expect(publishingDoc).toContain('không khẳng định đã pass nếu chỉ đọc cấu hình');
  });
});
