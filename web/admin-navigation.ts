import type { GoogleCallbackErrorCode } from '../shared/contracts';

export type AdminTab = 'links' | 'activity' | 'google';

export const ADMIN_TABS = [
  { tab: 'links', path: '/admin', label: 'Link chia sẻ' },
  { tab: 'activity', path: '/admin/activity', label: 'Hoạt động' },
  { tab: 'google', path: '/admin/google', label: 'Tài khoản Google' },
] as const satisfies readonly { tab: AdminTab; path: string; label: string }[];

/** Accept only admin pathnames (including one trailing slash), not arbitrary URLs. */
export function resolveAdminTab(pathname: string): AdminTab | null {
  const path = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return ADMIN_TABS.find((item) => item.path === path)?.tab ?? null;
}

export function adminTabPath(tab: AdminTab): string {
  return ADMIN_TABS.find((item) => item.tab === tab)!.path;
}

export interface GoogleCallbackMetadata {
  isCallback: boolean;
  message: string;
  tone: 'success' | 'error' | null;
}

const callbackMessages: Record<GoogleCallbackErrorCode, string> = {
  OAUTH_CLIENT_NOT_CONFIGURED: 'Chưa cấu hình ứng dụng Google. Đăng nhập để hoàn tất thiết lập.',
  OAUTH_CALLBACK_INVALID: 'Không thể xác nhận kết quả kết nối Google. Hãy bắt đầu kết nối lại.',
  OAUTH_STATE_INVALID: 'Phiên kết nối Google đã hết hạn hoặc không hợp lệ. Hãy kết nối lại.',
  OAUTH_DENIED: 'Bạn đã hủy cấp quyền Google. Có thể kết nối lại khi sẵn sàng.',
  OAUTH_TOKEN_INVALID: 'Google chưa cấp thông tin truy cập hợp lệ. Hãy kết nối lại.',
  SCOPE_NOT_GRANTED: 'Chưa được cấp đủ quyền Drive. Kết nối lại và đánh dấu ô quyền Google Drive.',
  ACCOUNT_LIMIT_REACHED: 'Đã đạt giới hạn 10 tài khoản Google.',
  DRIVE_AUTH_UNAVAILABLE: 'Không thể xác thực với Google Drive. Hãy kết nối lại tài khoản.',
  DRIVE_UNAVAILABLE: 'Chưa thể kết nối Google Drive. Hãy thử kết nối lại sau.',
};

/** Safe display metadata only: never return raw codes, descriptions, state or query. */
export function parseGoogleCallback(search: string | URLSearchParams): GoogleCallbackMetadata {
  const query = typeof search === 'string' ? new URLSearchParams(search) : search;
  const results = query.getAll('google');
  if (results.length !== 1) return { isCallback: false, message: '', tone: null };
  if (results[0] === 'connected') return {
    isCallback: true,
    message: 'Đã kết nối tài khoản Google. Đăng nhập nếu cần để xem tài khoản.',
    tone: 'success',
  };
  if (results[0] !== 'error') return { isCallback: false, message: '', tone: null };
  const codes = query.getAll('code');
  const code = codes.length === 1 ? codes[0] : null;
  return {
    isCallback: true,
    message: code && Object.hasOwn(callbackMessages, code)
      ? callbackMessages[code as GoogleCallbackErrorCode]
      : 'Không thể hoàn tất kết nối Google. Hãy bắt đầu kết nối lại.',
    tone: 'error',
  };
}

/** Names removed by the auth boundary; this module never reads or writes location. */
export const GOOGLE_CALLBACK_QUERY_KEYS = ['google', 'code', 'state', 'error', 'error_description'] as const;
