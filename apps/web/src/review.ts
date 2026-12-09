import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from './api';
import { t } from './i18n';

export const REVIEW_STATUSES = ['auto_approved', 'held', 'approved', 'rejected', 'not_required'];
export const RULE_TYPES = ['amount_over', 'risk_words', 'incomplete_address', 'duplicate_order', 'stock_problem', 'always_review'];

export const reviewLabel = (s: string) => t(`review.${s}`);
export const ruleTypeLabel = (s: string) => t(`reviewRule.${s}`);
export function reviewTag(s: string): 'success' | 'warning' | 'danger' | 'info' {
  return s === 'held' ? 'warning' : s === 'rejected' ? 'danger' : s === 'not_required' ? 'info' : 'success';
}

/** Approve (optional note) or reject (reason required) some orders; resolves true when done. */
export async function decide(orderIds: string[], decision: 'approve' | 'reject'): Promise<boolean> {
  let note: string | undefined;
  try {
    const r = await ElMessageBox.prompt(
      decision === 'approve'
        ? t('Release {n} orders for shipping? A note is optional.', { n: orderIds.length })
        : t('Reject {n} orders? They cannot ship. Cancel them in the store; their stock is released when the cancellation is pulled.', { n: orderIds.length }),
      decision === 'approve' ? t('Approve') : t('Reject'),
      {
        inputPlaceholder: decision === 'approve' ? t('Note (optional)') : t('Reason (required)'),
        inputValidator: (v: string) => decision === 'approve' || !!v?.trim() || t('Give a reason'),
        confirmButtonText: decision === 'approve' ? t('Approve') : t('Reject'),
        type: decision === 'approve' ? 'info' : 'warning',
      },
    );
    note = r.value?.trim() || undefined;
  } catch {
    return false;
  }
  try {
    await api.post(`/order-review/${decision}`, { orderIds, note });
    ElMessage.success(decision === 'approve' ? t('Released for shipping') : t('Rejected'));
    return true;
  } catch (e) {
    ElMessage.error(errorText(e));
    return false;
  }
}
