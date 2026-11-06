import { describe, expect, it } from 'vitest';
import { ADMIN_TABS, GOOGLE_CALLBACK_QUERY_KEYS, adminTabPath, parseGoogleCallback, resolveAdminTab } from '../web/admin-navigation';

const noCallback = { isCallback: false, message: '', tone: null };
const genericError = { isCallback: true, message: 'Không thể hoàn tất kết nối Google. Hãy bắt đầu kết nối lại.', tone: 'error' };

describe('pure admin navigation', () => {
  it('defines exactly the three approved canonical paths and labels', () => {
    expect(ADMIN_TABS).toEqual([
      { tab: 'links', path: '/admin', label: 'Link chia sẻ' },
      { tab: 'activity', path: '/admin/activity', label: 'Hoạt động' },
      { tab: 'google', path: '/admin/google', label: 'Tài khoản Google' },
    ]);
  });

  it.each([
    ['/admin', 'links'], ['/admin/', 'links'],
    ['/admin/activity', 'activity'], ['/admin/activity/', 'activity'],
    ['/admin/google', 'google'], ['/admin/google/', 'google'],
  ] as const)('resolves %s without browser globals', (path, tab) => {
    expect(resolveAdminTab(path)).toBe(tab);
    expect(adminTabPath(tab)).toBe(path.replace(/\/$/u, ''));
  });

  it.each(['', '/', '/admin//', '/admin/google//', '/admin/google/child', '/admin/activity/child', '/administer', '/ADMIN', '/share/id', '/admin?google=connected', '/admin#google', 'https://gather.example/admin', '//gather.example/admin', '/admin/%67oogle'])('rejects non-admin pathname %j', (path) => {
    expect(resolveAdminTab(path)).toBeNull();
  });
});

describe('safe Google callback metadata', () => {
  it('uses fixed informational success copy, not untrusted identity or readiness claims', () => {
    expect(parseGoogleCallback('?google=connected&email=private@example.com&state=private-state&error_description=private-description&code=private-code')).toEqual({
      isCallback: true,
      message: 'Đã kết nối tài khoản Google. Đăng nhập nếu cần để xem tài khoản.',
      tone: 'success',
    });
  });

  it.each([
    ['OAUTH_CLIENT_NOT_CONFIGURED', 'Chưa cấu hình ứng dụng Google. Đăng nhập để hoàn tất thiết lập.'],
    ['OAUTH_CALLBACK_INVALID', 'Không thể xác nhận kết quả kết nối Google. Hãy bắt đầu kết nối lại.'],
    ['OAUTH_STATE_INVALID', 'Phiên kết nối Google đã hết hạn hoặc không hợp lệ. Hãy kết nối lại.'],
    ['OAUTH_DENIED', 'Bạn đã hủy cấp quyền Google. Có thể kết nối lại khi sẵn sàng.'],
    ['OAUTH_TOKEN_INVALID', 'Google chưa cấp thông tin truy cập hợp lệ. Hãy kết nối lại.'],
    ['SCOPE_NOT_GRANTED', 'Chưa được cấp đủ quyền Drive. Kết nối lại và đánh dấu ô quyền Google Drive.'],
    ['ACCOUNT_LIMIT_REACHED', 'Đã đạt giới hạn 10 tài khoản Google.'],
    ['DRIVE_AUTH_UNAVAILABLE', 'Không thể xác thực với Google Drive. Hãy kết nối lại tài khoản.'],
    ['DRIVE_UNAVAILABLE', 'Chưa thể kết nối Google Drive. Hãy thử kết nối lại sau.'],
  ])('allowlists the server callback code %s', (code, message) => {
    expect(parseGoogleCallback(`?google=error&code=${code}&state=private-state&error_description=private-description`)).toEqual({ isCallback: true, message, tone: 'error' });
  });

  it.each(['', 'UNKNOWN_SECRET_CODE', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'DRIVE_QUOTA_EXCEEDED', 'oauth_denied', '<script>alert(1)</script>'])('uses safe generic copy for unrecognized/prototype code %j', (code) => {
    const query = new URLSearchParams({ google: 'error', code, state: 'private-state', error_description: 'private-description' });
    expect(parseGoogleCallback(query)).toEqual(genericError);
  });

  it.each([
    '?google=error', '?google=error&code=OAUTH_DENIED&code=OAUTH_DENIED',
    '?google=error&code=OAUTH_DENIED&code=private-code', '?google=error&code=&code=OAUTH_DENIED',
  ])('keeps error routing but never chooses one duplicate/missing code (%s)', (search) => {
    expect(parseGoogleCallback(search)).toEqual(genericError);
  });

  it.each([
    '', '?state=private-state&code=OAUTH_DENIED&error_description=private-description',
    '?google=', '?google=unknown', '?google=Connected',
    '?google=connected&google=connected', '?google=connected&google=error&code=OAUTH_DENIED',
    '?google=error&google=error&code=OAUTH_DENIED', '?google=unknown&google=error',
  ])('does not force navigation or a banner for invalid/duplicate google (%s)', (search) => {
    expect(parseGoogleCallback(search)).toEqual(noCallback);
  });

  it('does not mutate query data and exposes only safe display metadata', () => {
    const query = new URLSearchParams('keep=1&google=error&code=OAUTH_DENIED&state=private-state&error=private-error&error_description=private-description');
    const before = query.toString();
    const result = parseGoogleCallback(query);
    expect(query.toString()).toBe(before);
    expect(Object.keys(result).sort()).toEqual(['isCallback', 'message', 'tone']);
    expect(JSON.stringify(result)).not.toMatch(/private-|OAUTH_DENIED/);
    expect(GOOGLE_CALLBACK_QUERY_KEYS).toEqual(['google', 'code', 'state', 'error', 'error_description']);
  });
});
