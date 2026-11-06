import { useId } from 'react';
import type { GoogleAccountDto, GoogleQuotaDto } from '../shared/contracts';
import './google-account-ui.css';

type AccountIdentity = Pick<GoogleAccountDto, 'id' | 'email'>;

export function accountLabel(account: AccountIdentity): string {
  return account.email || (account.id === 'env' ? 'Tài khoản từ biến môi trường' : 'Tài khoản Google');
}

/** Root names describe the account type, not an inferred share folder path. */
export function accountRootLabel(account: Pick<GoogleAccountDto, 'id'>): string {
  return account.id === 'env' ? 'Team Uploads' : 'Gather Uploads';
}

export const accountStatusLabels: Record<GoogleAccountDto['status'], string> = {
  active: 'Hoạt động',
  provisioning: 'Đang tạo thư mục',
  needs_reauth: 'Cần cấp quyền lại',
  disabled: 'Đã tắt',
};

export function accountDisabledReason(account: Pick<GoogleAccountDto, 'status'>): string | null {
  switch (account.status) {
    case 'active': return null;
    case 'provisioning': return 'Thư mục gốc chưa sẵn sàng; hãy kết nối lại tài khoản.';
    case 'needs_reauth': return 'Cần cấp quyền lại trước khi nhận file mới.';
    case 'disabled': return 'Tài khoản đã tắt, không nhận file mới.';
  }
}

export interface AccountAvatarProps {
  account: AccountIdentity & Partial<Pick<GoogleAccountDto, 'displayName'>>;
  size?: 'small' | 'normal';
}

/** Decorative local initials only; identity is always rendered as adjacent text. */
export function AccountAvatar({ account, size = 'normal' }: AccountAvatarProps) {
  const initial = Array.from((account.displayName || account.email || (account.id === 'env' ? 'E' : 'G')).trim())[0] || 'G';
  return <span className={`google-account-avatar${size === 'small' ? ' google-account-avatar-small' : ''}`} aria-hidden="true">{initial.toLocaleUpperCase('vi-VN')}</span>;
}

export function AccountIdentity({ account }: { account: AccountAvatarProps['account'] }) {
  return <span className="google-account-identity"><AccountAvatar account={account} size="small" /><span>{accountLabel(account)}</span></span>;
}

function quotaInteger(value: string | null | undefined): bigint | null {
  return value !== null && value !== undefined && /^\d+$/u.test(value) ? BigInt(value) : null;
}

/** Integer arithmetic preserves zero and arbitrarily large contract decimal strings. */
export function formatQuotaBytes(bytes: bigint): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let divisor = 1n;
  let index = 0;
  while (index < units.length - 1 && bytes >= divisor * 1024n) { divisor *= 1024n; index += 1; }
  const tenths = (bytes * 10n + divisor / 2n) / divisor;
  const whole = new Intl.NumberFormat('vi-VN').format(tenths / 10n);
  const fraction = index > 0 && tenths % 10n !== 0n ? `,${tenths % 10n}` : '';
  return `${whole}${fraction} ${units[index]}`;
}

export interface AccountQuotaPresentation {
  text: string;
  summary: string;
  percent: number | null;
  exhausted: boolean;
}

export function accountQuotaPresentation(quota: GoogleQuotaDto | null): AccountQuotaPresentation {
  const usage = quotaInteger(quota?.usage);
  const limit = quotaInteger(quota?.limit);
  if (!quota) return { text: 'Dung lượng: chưa biết. Chọn Kiểm tra để cập nhật.', summary: 'Dung lượng chưa biết', percent: null, exhausted: false };
  if (quota.limit === null) return {
    text: `Không có hạn mức dung lượng công bố; đã dùng ${usage === null ? 'chưa biết' : formatQuotaBytes(usage)}.`,
    summary: 'Không có hạn mức công bố', percent: null, exhausted: false,
  };
  if (limit === null || usage === null) return {
    text: `Đã dùng: chưa biết / Hạn mức ${limit === null ? 'chưa biết' : formatQuotaBytes(limit)}.`,
    summary: 'Dung lượng còn lại chưa biết', percent: null, exhausted: false,
  };
  const remaining = usage >= limit ? 0n : limit - usage;
  const percent = limit === 0n || usage >= limit ? 100 : Number(usage * 10000n / limit) / 100;
  return {
    text: `Đã dùng ${formatQuotaBytes(usage)} / ${formatQuotaBytes(limit)} · Còn ${formatQuotaBytes(remaining)}`,
    summary: `Còn ${formatQuotaBytes(remaining)}`,
    percent, exhausted: remaining === 0n,
  };
}

export function AccountQuota({ account }: { account: Pick<GoogleAccountDto, 'id' | 'email' | 'quota'> }) {
  const quota = accountQuotaPresentation(account.quota);
  return <div className="google-account-quota">
    <p>{quota.text}</p>
    {quota.percent !== null && <progress max={100} value={quota.percent} aria-label={`Dung lượng đã dùng của ${accountLabel(account)}`} aria-valuetext={quota.text} title={quota.text} />}
    {quota.exhausted && <p className="google-account-quota-warning">Đã hết dung lượng khả dụng.</p>}
  </div>;
}

export interface AccountRadioGroupProps {
  accounts: readonly GoogleAccountDto[];
  value: string | null;
  onChange: (accountId: string) => void;
  legend: string;
  name?: string;
  disabled?: boolean;
  /** Additional caller-owned constraints, e.g. disallow the transfer source. */
  getDisabledReason?: (account: GoogleAccountDto) => string | null | undefined;
}

/** No default-selection policy or effects: checked is solely the supplied value. */
export function AccountRadioGroup({ accounts, value, onChange, legend, name, disabled = false, getDisabledReason }: AccountRadioGroupProps) {
  const id = useId();
  return <fieldset className="google-account-radio-group" disabled={disabled}>
    <legend>{legend}</legend>
    <div className="google-account-radio-options">{accounts.map((account, index) => {
      const reason = accountDisabledReason(account) || getDisabledReason?.(account);
      const metadataId = `${id}-${index}-metadata`;
      const reasonId = `${id}-${index}-reason`;
      return <label key={account.id} className="google-account-radio-card" data-selected={value === account.id} data-unavailable={Boolean(reason)}>
        <input type="radio" name={name || `${id}-account`} value={account.id} checked={value === account.id} disabled={disabled || Boolean(reason)}
          aria-label={accountLabel(account)} aria-describedby={`${metadataId}${reason ? ` ${reasonId}` : ''}`}
          onChange={(event) => { if (event.target.checked) onChange(account.id); }} />
        <AccountAvatar account={account} size="small" />
        <span className="google-account-radio-text"><strong>{accountLabel(account)}</strong>
          <span id={metadataId}>{accountQuotaPresentation(account.quota).summary}{account.isDefault ? ' · ★ Mặc định' : ''}{account.id === 'env' ? ' · Biến môi trường' : ''}</span>
          {reason && <span id={reasonId} className="google-account-radio-reason">{reason}</span>}
        </span>
      </label>;
    })}</div>
  </fieldset>;
}
